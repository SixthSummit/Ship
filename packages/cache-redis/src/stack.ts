import {
  createRedisCacheBackend,
  type RedisCacheBackendOptions,
  RedisCacheError,
  type RedisLike,
} from "./index.js";

/** Default TCP keep-alive interval (ms) applied to every shared Redis client. */
export const DEFAULT_REDIS_KEEP_ALIVE_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

/** Fail-fast options for request-path lookups and read caches. */
export const SHIP_REDIS_FAIL_FAST_OPTIONS = Object.freeze({
  keepAlive: DEFAULT_REDIS_KEEP_ALIVE_MS,
  maxRetriesPerRequest: 1,
  connectTimeout: 5_000,
  enableOfflineQueue: false,
} as const);

/** Retry-forever options for background workers, locks, and pub/sub connections. */
export const SHIP_REDIS_RETRY_FOREVER_OPTIONS = Object.freeze({
  keepAlive: DEFAULT_REDIS_KEEP_ALIVE_MS,
  maxRetriesPerRequest: null,
} as const);

export type ShipRedisClientOptions = Readonly<Record<string, unknown>> & {
  readonly keepAlive: number;
  readonly maxRetriesPerRequest: number | null;
};

export interface ShipRedisClient extends RedisLike {
  setMaxListeners?(maxListeners: number): unknown;
  quit?(): Promise<unknown>;
  disconnect?(reconnect?: boolean): void;
}

export type ShipRedisClientRole =
  | "failFast"
  | "retryForever"
  | "bullmqWorker"
  | "realtimeSubscriber";

export type ShipRedisClientConstructor<TClient extends ShipRedisClient = ShipRedisClient> = new (
  url: string,
  options?: ShipRedisClientOptions,
) => TClient;

export type ShipRedisStackOptions<TClient extends ShipRedisClient = ShipRedisClient> = {
  /** Shared TCP keep-alive interval in milliseconds. Defaults to `30_000`. */
  readonly keepAliveMs?: number;
  /** Extra driver options merged under role-specific defaults. */
  readonly clientOptions?: Readonly<Record<string, unknown>>;
  /** Build a fail-fast `CacheBackend` over the shared `failFast` client. */
  readonly cache?: boolean | Omit<RedisCacheBackendOptions, "client">;
  /** Provision dedicated BullMQ `queue` (shared `retryForever`) and `worker` clients. */
  readonly bullmq?: boolean;
  /** Provision Socket.IO realtime `{ commands, subscriber }` clients. */
  readonly realtime?: boolean;
  /** Timeout per client `quit()` before falling back to `disconnect()`. Defaults to `5_000`. */
  readonly closeTimeoutMs?: number;
} & (
  | {
      readonly url: string;
      readonly Redis: ShipRedisClientConstructor<TClient>;
      readonly createClient?: undefined;
    }
  | {
      readonly createClient: (
        options: ShipRedisClientOptions,
        role: ShipRedisClientRole,
      ) => TClient;
      readonly url?: undefined;
      readonly Redis?: undefined;
    }
);

export type ShipRedisStack<TClient extends ShipRedisClient = ShipRedisClient> = Readonly<{
  /** Shared fail-fast connection for HTTP caches, rate limits, and short lookups. */
  readonly failFast: TClient;
  /** Shared retry-forever connection for locks, queues, and realtime commands. */
  readonly retryForever: TClient;
  readonly cache?: ReturnType<typeof createRedisCacheBackend>;
  readonly bullmq?: { readonly queue: TClient; readonly worker: TClient };
  readonly realtime?: { readonly commands: TClient; readonly subscriber: TClient };
  /** Registers shutdown work executed LIFO before closing Redis clients. */
  readonly onBeforeClose: (hook: () => void | Promise<void>) => void;
  /** Idempotently runs hooks and closes clients in reverse-dependency order. */
  readonly close: () => Promise<void>;
}>;

/**
 * Provisions shared process-wide Redis clients with TCP keep-alive,
 * `setMaxListeners(0)`, role-appropriate retry policies, and deterministic
 * shutdown ordering (hooks LIFO -> subscriber -> worker -> retryForever -> failFast).
 */
export function createShipRedisStack<TClient extends ShipRedisClient>(
  options: ShipRedisStackOptions<TClient>,
): ShipRedisStack<TClient> {
  assertStackOptions(options);
  const keepAliveMs = options.keepAliveMs ?? DEFAULT_REDIS_KEEP_ALIVE_MS;
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const baseOptions = options.clientOptions ?? {};

  const instantiate = (
    roleOptions: Readonly<Record<string, unknown>>,
    role: ShipRedisClientRole,
  ): TClient => {
    const merged: ShipRedisClientOptions = {
      ...baseOptions,
      ...roleOptions,
      keepAlive: keepAliveMs,
      maxRetriesPerRequest:
        roleOptions.maxRetriesPerRequest === null ? null : Number(roleOptions.maxRetriesPerRequest),
    };
    const client = options.createClient
      ? options.createClient(merged, role)
      : new options.Redis(options.url, merged);
    client.setMaxListeners?.(0);
    return client;
  };

  const createdClients: TClient[] = [];
  let failFast: TClient;
  let retryForever: TClient;
  let worker: TClient | undefined;
  let subscriber: TClient | undefined;
  try {
    failFast = instantiate(SHIP_REDIS_FAIL_FAST_OPTIONS, "failFast");
    createdClients.push(failFast);
    retryForever = instantiate(SHIP_REDIS_RETRY_FOREVER_OPTIONS, "retryForever");
    createdClients.push(retryForever);
    if (options.bullmq) {
      worker = instantiate(SHIP_REDIS_RETRY_FOREVER_OPTIONS, "bullmqWorker");
      createdClients.push(worker);
    }
    if (options.realtime) {
      subscriber = instantiate(SHIP_REDIS_RETRY_FOREVER_OPTIONS, "realtimeSubscriber");
      createdClients.push(subscriber);
    }
  } catch (error) {
    for (const client of createdClients.reverse()) {
      try {
        client.disconnect?.();
      } catch {
        // Best-effort cleanup while rethrowing the original construction error.
      }
    }
    throw error;
  }

  const cache = options.cache
    ? createRedisCacheBackend({
        client: failFast,
        ...(typeof options.cache === "object" ? options.cache : {}),
      })
    : undefined;

  const beforeCloseHooks: Array<() => void | Promise<void>> = [];
  let closing: Promise<void> | undefined;

  const onBeforeClose = (hook: () => void | Promise<void>): void => {
    if (closing) {
      throw new RedisCacheError(
        "SHIP_CACHE_REDIS_OPTIONS_INVALID",
        "cannot register onBeforeClose hook after close() has started",
      );
    }
    if (typeof hook !== "function") {
      throw new RedisCacheError(
        "SHIP_CACHE_REDIS_OPTIONS_INVALID",
        "onBeforeClose expects a function",
      );
    }
    beforeCloseHooks.push(hook);
  };

  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      const errors: unknown[] = [];
      for (const hook of [...beforeCloseHooks].reverse()) {
        try {
          await hook();
        } catch (error) {
          errors.push(error);
        }
      }
      const orderedClients: Array<TClient | undefined> = [
        subscriber,
        worker,
        retryForever,
        failFast,
      ];
      for (const client of orderedClients) {
        if (!client) continue;
        await closeClientSafely(client, closeTimeoutMs);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, "Failed to close one or more Redis stack resources");
      }
    })();
    return closing;
  };

  return Object.freeze({
    failFast,
    retryForever,
    ...(cache ? { cache } : {}),
    ...(worker ? { bullmq: Object.freeze({ queue: retryForever, worker }) } : {}),
    ...(subscriber ? { realtime: Object.freeze({ commands: retryForever, subscriber }) } : {}),
    onBeforeClose,
    close,
  });
}

async function closeClientSafely(client: ShipRedisClient, timeoutMs: number): Promise<void> {
  if (typeof client.quit !== "function") {
    try {
      client.disconnect?.();
    } catch {
      // Best-effort cleanup; do not abort closing remaining clients.
    }
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.quit(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Redis quit timed out")), timeoutMs);
      }),
    ]);
  } catch {
    try {
      client.disconnect?.();
    } catch {
      // Best-effort cleanup; do not abort closing remaining clients.
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function assertStackOptions<TClient extends ShipRedisClient>(
  options: ShipRedisStackOptions<TClient>,
): void {
  if (!options || typeof options !== "object") {
    throw new RedisCacheError(
      "SHIP_CACHE_REDIS_OPTIONS_INVALID",
      "createShipRedisStack requires an options object",
    );
  }
  const hasFactory = typeof options.createClient === "function";
  const hasConstructor =
    typeof options.url === "string" &&
    options.url.trim().length > 0 &&
    typeof options.Redis === "function";
  if (hasFactory === hasConstructor) {
    throw new RedisCacheError(
      "SHIP_CACHE_REDIS_OPTIONS_INVALID",
      "createShipRedisStack requires either createClient or { url, Redis }",
    );
  }
  if (
    options.keepAliveMs !== undefined &&
    (!Number.isSafeInteger(options.keepAliveMs) || options.keepAliveMs <= 0)
  ) {
    throw new RedisCacheError(
      "SHIP_CACHE_REDIS_OPTIONS_INVALID",
      "keepAliveMs must be a positive safe integer",
    );
  }
  if (
    options.closeTimeoutMs !== undefined &&
    (!Number.isSafeInteger(options.closeTimeoutMs) || options.closeTimeoutMs <= 0)
  ) {
    throw new RedisCacheError(
      "SHIP_CACHE_REDIS_OPTIONS_INVALID",
      "closeTimeoutMs must be a positive safe integer",
    );
  }
}

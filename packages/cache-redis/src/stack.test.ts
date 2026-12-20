import { describe, expect, it, vi } from "vitest";
import {
  createShipRedisStack,
  DEFAULT_REDIS_KEEP_ALIVE_MS,
  type ShipRedisClient,
  type ShipRedisClientOptions,
  type ShipRedisClientRole,
} from "./stack.js";

interface FakeClient extends ShipRedisClient {
  readonly role: string;
  readonly options: ShipRedisClientOptions;
  readonly setMaxListeners: ReturnType<typeof vi.fn>;
  readonly quit: ReturnType<typeof vi.fn>;
  readonly disconnect: ReturnType<typeof vi.fn>;
}

function makeFakeClient(
  role: string,
  options: ShipRedisClientOptions,
  events: string[],
  behavior: { quit?: () => Promise<unknown> } = {},
): FakeClient {
  return {
    role,
    options,
    set: vi.fn(async () => "OK"),
    get: vi.fn(async () => null),
    del: vi.fn(async () => 0),
    sadd: vi.fn(async () => 0),
    smembers: vi.fn(async () => []),
    pexpire: vi.fn(async () => 0),
    ping: vi.fn(async () => "PONG"),
    setMaxListeners: vi.fn(),
    quit: vi.fn(async () => {
      events.push(`quit:${role}`);
      if (behavior.quit) return await behavior.quit();
      return "OK";
    }),
    disconnect: vi.fn(() => {
      events.push(`disconnect:${role}`);
    }),
  };
}

describe("createShipRedisStack", () => {
  it("provisions shared clients with keep-alive, retry roles, and setMaxListeners(0)", () => {
    const events: string[] = [];
    const created: FakeClient[] = [];
    const stack = createShipRedisStack({
      cache: { keyPrefix: "app:" },
      bullmq: true,
      realtime: true,
      createClient: (options: ShipRedisClientOptions, role: ShipRedisClientRole) => {
        const client = makeFakeClient(role, options, events);
        created.push(client);
        return client;
      },
    });

    expect(created).toHaveLength(4);
    for (const client of created) {
      expect(client.options.keepAlive).toBe(DEFAULT_REDIS_KEEP_ALIVE_MS);
      expect(client.setMaxListeners).toHaveBeenCalledWith(0);
    }
    expect(stack.failFast.options).toMatchObject({
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    expect(stack.retryForever.options.maxRetriesPerRequest).toBeNull();
    expect(stack.bullmq?.queue).toBe(stack.retryForever);
    expect(stack.bullmq?.worker).not.toBe(stack.retryForever);
    expect(stack.bullmq?.worker.options.maxRetriesPerRequest).toBeNull();
    expect(stack.realtime?.commands).toBe(stack.retryForever);
    expect(stack.realtime?.subscriber).not.toBe(stack.retryForever);
    expect(stack.cache?.kind).toBe("ship.cache-backend");
  });

  it("supports constructing clients via { url, Redis } and custom keepAliveMs", () => {
    const events: string[] = [];
    const instances: FakeClient[] = [];
    class FakeRedis {
      constructor(url: string, options?: ShipRedisClientOptions) {
        expect(url).toBe("redis://127.0.0.1:6379");
        const instance = makeFakeClient(
          `client-${instances.length}`,
          options as ShipRedisClientOptions,
          events,
        );
        instances.push(instance);
        // biome-ignore lint/correctness/noConstructorReturn: test constructor fake
        return instance;
      }
    }

    const stack = createShipRedisStack({
      url: "redis://127.0.0.1:6379",
      Redis: FakeRedis as unknown as new (
        url: string,
        options?: ShipRedisClientOptions,
      ) => FakeClient,
      keepAliveMs: 15_000,
    });

    expect(instances).toHaveLength(2);
    expect(stack.failFast.options.keepAlive).toBe(15_000);
    expect(stack.retryForever.options.keepAlive).toBe(15_000);
    expect(stack.bullmq).toBeUndefined();
    expect(stack.realtime).toBeUndefined();
  });

  it("runs hooks LIFO before closing subscriber, worker, retryForever, then failFast", async () => {
    const events: string[] = [];
    const stack = createShipRedisStack({
      bullmq: true,
      realtime: true,
      createClient: (options, role) => makeFakeClient(role, options, events),
    });
    stack.onBeforeClose(() => {
      events.push("hook-1");
    });
    stack.onBeforeClose(() => {
      events.push("hook-2");
    });

    await Promise.all([stack.close(), stack.close()]);
    expect(events).toEqual([
      "hook-2",
      "hook-1",
      "quit:realtimeSubscriber",
      "quit:bullmqWorker",
      "quit:retryForever",
      "quit:failFast",
    ]);
  });

  it("falls back to disconnect when quit fails or times out", async () => {
    const events: string[] = [];
    const stack = createShipRedisStack({
      closeTimeoutMs: 20,
      createClient: (options, role) =>
        makeFakeClient(role, options, events, {
          quit:
            role === "failFast"
              ? async () => {
                  throw new Error("socket closed");
                }
              : () => new Promise(() => undefined),
        }),
    });

    await stack.close();
    expect(events).toContain("disconnect:retryForever");
    expect(events).toContain("disconnect:failFast");
  });

  it("rejects invalid construction options", () => {
    expect(() =>
      createShipRedisStack({} as unknown as Parameters<typeof createShipRedisStack>[0]),
    ).toThrow(expect.objectContaining({ code: "SHIP_CACHE_REDIS_OPTIONS_INVALID" }));
    expect(() =>
      createShipRedisStack({
        keepAliveMs: 0,
        createClient: (options, role) => makeFakeClient(role, options, []),
      }),
    ).toThrow(expect.objectContaining({ code: "SHIP_CACHE_REDIS_OPTIONS_INVALID" }));
  });

  it("disconnects already-created clients if instantiating a later client throws", () => {
    const events: string[] = [];
    expect(() =>
      createShipRedisStack({
        bullmq: true,
        createClient: (options, role) => {
          if (role === "bullmqWorker") throw new Error("worker init failed");
          return makeFakeClient(role, options, events);
        },
      }),
    ).toThrow("worker init failed");
    expect(events).toEqual(["disconnect:retryForever", "disconnect:failFast"]);
  });

  it("continues closing remaining clients if disconnect throws", async () => {
    const events: string[] = [];
    const stack = createShipRedisStack({
      createClient: (options, role) => {
        const client = makeFakeClient(role, options, events, {
          quit: async () => {
            throw new Error("quit failed");
          },
        });
        if (role === "retryForever") {
          client.disconnect.mockImplementation(() => {
            events.push("disconnect-throw:retryForever");
            throw new Error("disconnect failed");
          });
        }
        return client;
      },
    });

    await expect(stack.close()).resolves.toBeUndefined();
    expect(events).toContain("disconnect-throw:retryForever");
    expect(events).toContain("disconnect:failFast");
    expect(() => stack.onBeforeClose(() => undefined)).toThrow(
      expect.objectContaining({ code: "SHIP_CACHE_REDIS_OPTIONS_INVALID" }),
    );
  });
});

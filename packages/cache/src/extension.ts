import type {
  AnyModule,
  AnyOperation,
  CompiledApplication,
  DependencyBindings,
  EffectDependencyToken,
  ExtensionDeclarations,
  ExtensionJsonObject,
  InferSchemaOutput,
  KernelExtension,
  Operation,
  OperationAccess,
  OperationActor,
  OperationErrorDefinition,
  OperationGraphNode,
  OperationInputSchemas,
  OperationOutputSchemas,
  OperationOutputStatus,
  OperationSuccessResult,
  OperationTransactionDeclaration,
  OperationTransport,
} from "@sixthsummit/ship-core";
import {
  createOutboxWriter,
  defineExtension,
  describeOutboxOperation,
  InvalidOperationDefinitionError,
  isOutboxBackend,
  isTenantScope,
  OperationExecutionError,
  OperationFailure,
  transactionMode,
} from "@sixthsummit/ship-core";
import type {
  CacheBackend,
  CacheInvalidation,
  CacheInvalidationDeclaration,
  CacheScope,
  OperationCache,
} from "./cache.js";
import {
  CACHE_EXTENSION_ID,
  cacheControlHeader,
  cacheScopeKey,
  canonicalJson,
  createSingleFlight,
  deriveCacheKey,
  isCacheBackend,
  isCacheBackendDependencyToken,
  isCachedOperationResult,
  isCacheInvalidationList,
  isOperationCache,
  normalizeCacheInvalidations,
  scopedCacheTag,
} from "./cache.js";
import { CACHE_INVALIDATION_INTENT_ID, cacheInvalidationOutbox } from "./cache-invalidation.js";

export interface OperationCacheGraphNode {
  readonly ttlMs: number;
  readonly scope: CacheScope;
  readonly tags: readonly string[];
  readonly varies: boolean;
  readonly backendId: string;
  readonly cacheControl: string;
}

export interface OperationInvalidationGraphNode {
  readonly tag: string;
  readonly scope: "actor" | "tenant";
}

export interface OperationCacheExtensionData {
  readonly cache?: OperationCache<never>;
  readonly invalidates?: readonly CacheInvalidation<never>[];
}

export interface OperationCachePolicy<TInput = unknown> {
  readonly cache?: OperationCache<TInput>;
  readonly invalidates?: readonly CacheInvalidationDeclaration<TInput>[];
}

export interface OperationCacheResultMetadata {
  readonly status: "hit" | "miss";
  readonly cacheControl: string;
}

export interface OperationCacheGraphProjection {
  readonly cache?: OperationCacheGraphNode;
  readonly invalidates?: readonly string[];
  readonly invalidatesScoped?: readonly OperationInvalidationGraphNode[];
}

function normalizeCachePolicy<TInput>(
  policy: OperationCachePolicy<TInput>,
  operationId?: string,
): OperationCacheExtensionData {
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) {
    throw new InvalidOperationDefinitionError(
      "SHIP_OPERATION_CACHE_INVALID",
      "cache policy must be an object with cache and/or invalidates",
      { operationId, field: "cache" },
    );
  }
  if (policy.cache !== undefined && !isOperationCache(policy.cache)) {
    throw new InvalidOperationDefinitionError(
      "SHIP_OPERATION_CACHE_INVALID",
      "cache must declare a positive integer ttlMs, a scope of actor/tenant/public, optional vary(input) and unique lowercase tags, and tenant(arguments) exactly when the scope is tenant",
      { operationId, field: "cache" },
    );
  }
  if (policy.invalidates !== undefined && !isCacheInvalidationList(policy.invalidates)) {
    throw new InvalidOperationDefinitionError(
      "SHIP_OPERATION_INVALIDATES_INVALID",
      'invalidates must be a non-empty array of unique lowercase cache tags, each a string or { tag, scope: "tenant", tenant(arguments) }',
      { operationId, field: "invalidates" },
    );
  }
  return Object.freeze({
    ...(policy.cache
      ? {
          cache: Object.freeze({
            ttlMs: policy.cache.ttlMs,
            scope: policy.cache.scope,
            ...(policy.cache.vary ? { vary: policy.cache.vary } : {}),
            ...(policy.cache.tags ? { tags: Object.freeze([...policy.cache.tags]) } : {}),
            ...(policy.cache.tenant ? { tenant: policy.cache.tenant } : {}),
          }) as OperationCache<never>,
        }
      : {}),
    ...(policy.invalidates
      ? {
          invalidates: normalizeCacheInvalidations(
            policy.invalidates,
          ) as readonly CacheInvalidation<never>[],
        }
      : {}),
  });
}

/**
 * Returns the `extensions` fragment attaching a declared read cache and/or
 * invalidation tags inside `defineOperation({ extensions: { ...cacheOperation(...) } })`.
 */
export function cacheOperation<TInput = unknown>(
  policy: OperationCachePolicy<TInput>,
): Readonly<Record<typeof CACHE_EXTENSION_ID, OperationCacheExtensionData>> {
  return Object.freeze({
    [CACHE_EXTENSION_ID]: normalizeCachePolicy(policy),
  });
}

/**
 * Attaches a declared read cache and/or invalidation policy to an operation
 * while preserving its full inferred input/output/dependency types.
 */
export function withCache<
  TId extends string,
  TInput extends OperationInputSchemas,
  TOutput extends OperationOutputSchemas,
  TDependencies extends DependencyBindings,
  TErrors extends readonly OperationErrorDefinition[],
  TAccess extends OperationAccess,
  TTransaction extends OperationTransactionDeclaration,
  TSuccessStatus extends OperationOutputStatus<TOutput>,
  TEffects extends readonly EffectDependencyToken[],
  TTransport extends OperationTransport | undefined,
  TExtensions extends ExtensionDeclarations = Readonly<Record<never, never>>,
>(
  operation: Operation<
    TId,
    TInput,
    TOutput,
    TDependencies,
    TErrors,
    TAccess,
    TTransaction,
    TSuccessStatus,
    TEffects,
    TTransport,
    TExtensions
  >,
  policy: OperationCachePolicy<{
    readonly [TKey in keyof TInput]: InferSchemaOutput<TInput[TKey]>;
  }>,
): Operation<
  TId,
  TInput,
  TOutput,
  TDependencies,
  TErrors,
  TAccess,
  TTransaction,
  TSuccessStatus,
  TEffects,
  TTransport,
  TExtensions & Readonly<Record<typeof CACHE_EXTENSION_ID, OperationCacheExtensionData>>
> {
  const normalized = normalizeCachePolicy(policy, operation.id);
  const extensions = Object.freeze({
    ...(operation.extensions ?? {}),
    [CACHE_EXTENSION_ID]: normalized,
  }) as TExtensions & Readonly<Record<typeof CACHE_EXTENSION_ID, OperationCacheExtensionData>>;
  return Object.freeze({ ...operation, extensions });
}

function readData(operation: AnyOperation): OperationCacheExtensionData | undefined {
  const extensions = operation.extensions;
  if (!extensions || !Object.hasOwn(extensions, CACHE_EXTENSION_ID)) return undefined;
  const candidate = extensions[CACHE_EXTENSION_ID];
  return typeof candidate === "object" && candidate !== null
    ? (candidate as OperationCacheExtensionData)
    : undefined;
}

export function readOperationCache(operation: AnyOperation): OperationCache<never> | undefined {
  return readData(operation)?.cache;
}

export function readOperationInvalidates(
  operation: AnyOperation,
): readonly CacheInvalidation<never>[] | undefined {
  return readData(operation)?.invalidates;
}

export function readCacheResult(
  result: Pick<OperationSuccessResult, "extensions">,
): OperationCacheResultMetadata | undefined {
  const value = result.extensions?.[CACHE_EXTENSION_ID];
  if (typeof value !== "object" || value === null) return undefined;
  const status = Reflect.get(value, "status");
  const cacheControl = Reflect.get(value, "cacheControl");
  if ((status !== "hit" && status !== "miss") || typeof cacheControl !== "string") {
    return undefined;
  }
  return { status, cacheControl };
}

export function readOperationCacheGraph(
  node: Pick<OperationGraphNode, "extensions">,
): OperationCacheGraphProjection | undefined {
  const value = node.extensions?.[CACHE_EXTENSION_ID];
  if (typeof value !== "object" || value === null) return undefined;
  return value as OperationCacheGraphProjection;
}

interface PreparedCache {
  readonly backend: CacheBackend;
  readonly key: string;
  readonly ttlMs: number;
  readonly tags: readonly string[];
  readonly cacheControl: string;
}

const VERSIONS_STORE_KEY = "operationVersions";
const SINGLE_FLIGHT_STORE_KEY = "singleFlight";

function versionsStore(executorStore: Map<string, unknown>): Map<string, Promise<string>> {
  const existing = executorStore.get(VERSIONS_STORE_KEY);
  if (existing instanceof Map) return existing as Map<string, Promise<string>>;
  const created = new Map<string, Promise<string>>();
  executorStore.set(VERSIONS_STORE_KEY, created);
  return created;
}

function singleFlightStore(
  executorStore: Map<string, unknown>,
): ReturnType<typeof createSingleFlight> {
  const existing = executorStore.get(SINGLE_FLIGHT_STORE_KEY);
  if (typeof existing === "function") return existing as ReturnType<typeof createSingleFlight>;
  const created = createSingleFlight();
  executorStore.set(SINGLE_FLIGHT_STORE_KEY, created);
  return created;
}

function operationVersion(
  app: CompiledApplication<string, readonly AnyModule[]>,
  operation: AnyOperation,
  versions: Map<string, Promise<string>>,
): Promise<string> {
  const existing = versions.get(operation.id);
  if (existing) return existing;
  const node = app.graph.operations.find((candidate) => candidate.id === operation.id);
  const created = deriveCacheKey({
    operationId: operation.id,
    version: app.id,
    scopeKey: "graph",
    input: JSON.parse(canonicalJson(node ?? { id: operation.id })) as unknown,
  });
  versions.set(operation.id, created);
  return created;
}

async function prepareCache(
  app: CompiledApplication<string, readonly AnyModule[]>,
  operation: AnyOperation,
  input: Readonly<Record<string, unknown>>,
  context: Readonly<{ requestId: string; actor?: OperationActor }>,
  resolveProvider: (providerId: string) => Promise<unknown>,
  versions: Map<string, Promise<string>>,
): Promise<PreparedCache | undefined> {
  const declaration = readOperationCache(operation);
  if (!declaration) return undefined;
  if (operation.transport?.response?.mode === "stream") return undefined;

  const token = Object.values(operation.dependencies).find(isCacheBackendDependencyToken);
  if (!token) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_CACHE_BACKEND_INVALID",
      `cached operation ${JSON.stringify(operation.id)} has no cache backend dependency after compilation`,
      { operationId: operation.id },
    );
  }
  const backend = await resolveProvider(token.id);
  if (!isCacheBackend(backend)) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_CACHE_BACKEND_INVALID",
      `provider ${JSON.stringify(token.id)} did not create a cache backend`,
      { operationId: operation.id, providerId: token.id },
    );
  }

  let scopeKey: string;
  try {
    if (declaration.scope === "tenant") {
      const tenant = await (
        declaration.tenant as (arguments_: unknown) => unknown | Promise<unknown>
      )({ input, context });
      scopeKey = cacheScopeKey("tenant", tenant as never);
    } else {
      scopeKey = cacheScopeKey(declaration.scope, context.actor);
    }
  } catch (error) {
    if (error instanceof OperationFailure || error instanceof OperationExecutionError) throw error;
    throw new OperationExecutionError(
      "SHIP_OPERATION_CACHE_TENANT_INVALID",
      `operation ${JSON.stringify(operation.id)} could not derive an authentic cache scope`,
      { operationId: operation.id, cause: error },
    );
  }

  let vary: readonly string[] = [];
  if (declaration.vary) {
    const derived = (declaration.vary as (value: unknown, subject: unknown) => unknown)(input, {
      actor: context.actor,
      context,
    });
    if (!Array.isArray(derived) || derived.some((item) => typeof item !== "string")) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_CACHE_KEY_INVALID",
        `operation ${JSON.stringify(operation.id)} cache vary(input) must return an array of strings`,
        { operationId: operation.id, providerId: token.id },
      );
    }
    vary = derived as readonly string[];
  }

  let key: string;
  try {
    key = await deriveCacheKey({
      operationId: operation.id,
      version: await operationVersion(app, operation, versions),
      scopeKey,
      input,
      vary,
    });
  } catch (error) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_CACHE_KEY_INVALID",
      `operation ${JSON.stringify(operation.id)} cache key could not be derived from its validated input`,
      { operationId: operation.id, providerId: token.id, cause: error },
    );
  }

  const declaredTags = declaration.tags ?? [];
  const tags =
    declaration.scope === "public"
      ? [...declaredTags]
      : [...declaredTags, ...declaredTags.map((tag) => scopedCacheTag(tag, scopeKey))];
  return {
    backend,
    key,
    ttlMs: declaration.ttlMs,
    tags: Object.freeze(tags),
    cacheControl: cacheControlHeader(declaration, operation.access),
  };
}

async function recordCacheInvalidation(
  operation: AnyOperation,
  input: Readonly<Record<string, unknown>>,
  context: Readonly<{ requestId: string; actor?: OperationActor }>,
  scope: object,
  resolveProvider: (providerId: string) => Promise<unknown>,
): Promise<void> {
  const invalidations = readOperationInvalidates(operation) ?? [];
  if (invalidations.length === 0) return;
  const providerId = cacheInvalidationOutbox.backend.id;
  const backend = await resolveProvider(providerId);
  if (!isOutboxBackend(backend) || backend.outboxId !== cacheInvalidationOutbox.id) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_CACHE_INVALIDATION_BACKEND_INVALID",
      `provider ${JSON.stringify(providerId)} did not create the cache-invalidation outbox backend`,
      { operationId: operation.id, providerId },
    );
  }
  const writer = createOutboxWriter(cacheInvalidationOutbox, backend, scope);
  for (const invalidation of invalidations) {
    if (invalidation.scope === "global") {
      await writer.enqueue(CACHE_INVALIDATION_INTENT_ID, { tag: invalidation.tag });
      continue;
    }
    const scopeKey =
      invalidation.scope === "actor"
        ? resolveInvalidationActor(operation, invalidation, context)
        : await resolveInvalidationTenant(operation, invalidation, input, context);
    await writer.enqueue(CACHE_INVALIDATION_INTENT_ID, { tag: invalidation.tag, scope: scopeKey });
  }
}

function resolveInvalidationActor(
  operation: AnyOperation,
  invalidation: { readonly tag: string },
  context: Readonly<{ requestId: string; actor?: OperationActor }>,
): string {
  try {
    return cacheScopeKey("actor", context.actor);
  } catch (error) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_CACHE_ACTOR_INVALID",
      `operation ${JSON.stringify(operation.id)} invalidates tag ${JSON.stringify(invalidation.tag)} per actor but ran without an authenticated actor`,
      { operationId: operation.id, cause: error },
    );
  }
}

async function resolveInvalidationTenant(
  operation: AnyOperation,
  invalidation: { readonly tag: string; readonly tenant?: unknown },
  input: Readonly<Record<string, unknown>>,
  context: Readonly<{ requestId: string; actor?: OperationActor }>,
): Promise<string> {
  let tenant: unknown;
  try {
    tenant = await (invalidation.tenant as (arguments_: unknown) => unknown | Promise<unknown>)({
      input,
      context,
    });
  } catch (error) {
    if (error instanceof OperationFailure || error instanceof OperationExecutionError) throw error;
    throw new OperationExecutionError(
      "SHIP_OPERATION_CACHE_TENANT_INVALID",
      `operation ${JSON.stringify(operation.id)} could not derive an authentic tenant for invalidated tag ${JSON.stringify(invalidation.tag)}`,
      { operationId: operation.id, cause: error },
    );
  }
  if (!isTenantScope(tenant)) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_CACHE_TENANT_INVALID",
      `operation ${JSON.stringify(operation.id)} invalidates tag ${JSON.stringify(invalidation.tag)} per tenant but returned no authentic TenantScope`,
      { operationId: operation.id },
    );
  }
  return cacheScopeKey("tenant", tenant);
}

/** Composable kernel extension implementing declared read caching and durable tag invalidation. */
export function cacheExtension(): KernelExtension<
  typeof CACHE_EXTENSION_ID,
  undefined,
  undefined,
  OperationCacheExtensionData
> {
  return defineExtension<
    typeof CACHE_EXTENSION_ID,
    undefined,
    undefined,
    OperationCacheExtensionData
  >({
    id: CACHE_EXTENSION_ID,
    validate: (context) => {
      const cachedTags = new Set<string>();
      const scopedCachedTags = new Set<string>();
      const invalidators: { module: AnyModule; operation: AnyOperation }[] = [];
      let dispatched = false;

      for (const module of context.modules) {
        for (const provider of module.providers) {
          if (isCacheBackendDependencyToken(provider.token) && provider.lifetime !== "singleton") {
            context.report({
              code: "SHIP_CACHE_PROVIDER_LIFETIME_INVALID",
              message: `cache backend provider ${JSON.stringify(provider.token.id)} must use singleton lifetime`,
              hint: "A per-operation cache backend cannot share entries or single-flight across invocations.",
              moduleId: module.id,
              providerId: provider.token.id,
              path: "providers.lifetime",
            });
          }
        }
        for (const operation of module.operations) {
          const opCache = readOperationCache(operation);
          const opInvalidates = readOperationInvalidates(operation);
          if (opCache) {
            if (operation.transport?.response?.mode === "stream") {
              context.report({
                code: "SHIP_OPERATION_STREAM_CACHE_FORBIDDEN",
                message: `streaming operation ${JSON.stringify(operation.id)} declares a read cache`,
                hint: "Streams bypass the read cache: frames are never stored or replayed. Remove the cache declaration.",
                moduleId: module.id,
                operationId: operation.id,
                path: "cache",
              });
            }
            if (transactionMode(operation) === "write") {
              context.report({
                code: "SHIP_CACHE_TRANSACTION_FORBIDDEN",
                message: `write operation ${JSON.stringify(operation.id)} declares a read cache`,
                hint: "Declare cache only on transaction none or read operations; a write result is never replayed.",
                moduleId: module.id,
                operationId: operation.id,
                path: "cache",
              });
            }
            if (!Object.values(operation.dependencies).some(isCacheBackendDependencyToken)) {
              context.report({
                code: "SHIP_CACHE_BACKEND_UNBOUND",
                message: `operation ${JSON.stringify(operation.id)} declares a cache without binding a cache backend`,
                hint: "Add a cacheBackendDependency() binding to the operation dependencies.",
                moduleId: module.id,
                operationId: operation.id,
                path: "dependencies",
              });
            }
            if (opCache.scope === "public" && operation.access.kind === "optional-identity") {
              context.report({
                code: "SHIP_CACHE_PUBLIC_SCOPE_FORBIDDEN",
                message: `operation ${JSON.stringify(operation.id)} caches one shared entry but its optional-identity access declares that its output varies by caller`,
                hint: "Use scope actor for identified callers, or public access when the output is the same for everyone.",
                moduleId: module.id,
                operationId: operation.id,
                path: "cache.scope",
              });
            } else if (opCache.scope === "public" && operation.access.kind !== "public") {
              context.report({
                code: "SHIP_CACHE_PUBLIC_SCOPE_PROTECTED",
                severity: "warning",
                message: `operation ${JSON.stringify(operation.id)} caches one shared entry behind ${operation.access.kind} access: every caller allowed in observes the same stored result`,
                hint: "Confirm the handler output carries no per-caller dimension, or use scope actor or tenant. The HTTP projection stays Cache-Control: private.",
                moduleId: module.id,
                operationId: operation.id,
                path: "cache.scope",
              });
            }
            if (opCache.scope === "public" && (opCache.vary?.length ?? 0) >= 2) {
              context.report({
                code: "SHIP_CACHE_VARY_SUBJECT_PUBLIC",
                severity: "warning",
                message: `operation ${JSON.stringify(operation.id)} caches one shared entry but its vary(input, subject) reads the subject`,
                hint: "A public read whose key depends on the actor is actor-scoped: declare scope actor, or derive vary from input alone.",
                moduleId: module.id,
                operationId: operation.id,
                path: "cache.vary",
              });
            }
            if (
              opCache.scope === "actor" &&
              (operation.access.kind === "public" || operation.access.kind === "optional-identity")
            ) {
              context.report({
                code: "SHIP_CACHE_SCOPE_ACTOR_INVALID",
                message: `operation ${JSON.stringify(operation.id)} caches per actor but its access does not require one`,
                hint: "Use scope public for anonymous reads, or require an authenticated actor.",
                moduleId: module.id,
                operationId: operation.id,
                path: "cache.scope",
              });
            }
            for (const tag of opCache.tags ?? []) {
              cachedTags.add(tag);
              if (opCache.scope !== "public") {
                scopedCachedTags.add(`${opCache.scope}:${tag}`);
              }
            }
          }
          if (opInvalidates && opInvalidates.length > 0) {
            invalidators.push({ module, operation });
            if (
              opInvalidates.some((item) => item.scope === "actor") &&
              (operation.access.kind === "public" || operation.access.kind === "optional-identity")
            ) {
              context.report({
                code: "SHIP_CACHE_INVALIDATES_ACTOR_INVALID",
                message: `operation ${JSON.stringify(operation.id)} invalidates per actor but its access does not require one`,
                hint: "Require an authenticated actor on the write, or use the plain tag form to purge every actor's entries.",
                moduleId: module.id,
                operationId: operation.id,
                path: "invalidates",
              });
            }
            if (transactionMode(operation) !== "write") {
              context.report({
                code: "SHIP_CACHE_INVALIDATES_TRANSACTION_INVALID",
                message: `operation ${JSON.stringify(operation.id)} declares invalidates without a write transaction`,
                hint: "Set transaction to write so the purge intent commits or rolls back with the change it describes.",
                moduleId: module.id,
                operationId: operation.id,
                path: "invalidates",
              });
            }
            context.checkDependencies(
              module,
              { outbox: cacheInvalidationOutbox.writer },
              { operationId: operation.id, pathPrefix: "invalidates" },
            );
          }
          const role = describeOutboxOperation(operation);
          if (
            role?.role === "dispatcher" &&
            role.outboxId === cacheInvalidationOutbox.id &&
            role.intentIds.length > 0
          ) {
            dispatched = true;
          }
        }
      }

      for (const site of invalidators) {
        if (!dispatched) {
          context.report({
            code: "SHIP_CACHE_INVALIDATION_DISPATCHER_MISSING",
            message: `operation ${JSON.stringify(site.operation.id)} invalidates cache tags but no cache-invalidation dispatcher is composed into the application`,
            hint: "Mount defineCacheInvalidationModule() once so recorded purge intents are performed.",
            moduleId: site.module.id,
            operationId: site.operation.id,
            providerId: cacheInvalidationOutbox.id,
            path: "invalidates",
          });
        }
        const invalidations = [...(readOperationInvalidates(site.operation) ?? [])].sort(
          (left, right) => left.tag.localeCompare(right.tag),
        );
        for (const invalidation of invalidations) {
          const tag = invalidation.tag;
          if (cachedTags.has(tag)) {
            if (
              invalidation.scope !== "global" &&
              !scopedCachedTags.has(`${invalidation.scope}:${tag}`)
            ) {
              context.report({
                code: "SHIP_CACHE_TAG_SCOPE_UNMATCHED",
                severity: "warning",
                message: `operation ${JSON.stringify(site.operation.id)} invalidates tag ${JSON.stringify(tag)} per ${invalidation.scope} but no ${invalidation.scope}-scoped cached operation declares it`,
                hint: `Only scope ${invalidation.scope} reads store ${invalidation.scope}-qualified tags; use the plain tag form to purge entries stored under another scope.`,
                moduleId: site.module.id,
                operationId: site.operation.id,
                path: "invalidates",
              });
            }
            continue;
          }
          context.report({
            code: "SHIP_CACHE_TAG_UNKNOWN",
            severity: "warning",
            message: `operation ${JSON.stringify(site.operation.id)} invalidates tag ${JSON.stringify(tag)} that no cached operation declares`,
            hint: "Tag the read that should be purged, or drop the tag from invalidates.",
            moduleId: site.module.id,
            operationId: site.operation.id,
            path: `invalidates.${tag}`,
          });
        }
      }
    },
    projectGraph: (context) => {
      const operations: Record<string, ExtensionJsonObject> = {};
      for (const operation of context.operationById.values()) {
        const opCache = readOperationCache(operation);
        const opInvalidates = readOperationInvalidates(operation);
        if (!opCache && (!opInvalidates || opInvalidates.length === 0)) continue;
        const entry: Record<string, unknown> = {};
        if (opCache) {
          const backend = Object.values(operation.dependencies).find(isCacheBackendDependencyToken);
          entry.cache = {
            ttlMs: opCache.ttlMs,
            scope: opCache.scope,
            tags: [...(opCache.tags ?? [])].sort(),
            varies: typeof opCache.vary === "function",
            backendId: backend?.id ?? "",
            cacheControl: cacheControlHeader(opCache, operation.access),
          };
        }
        if (opInvalidates && opInvalidates.length > 0) {
          entry.invalidates = opInvalidates.map((item) => item.tag).sort();
          if (opInvalidates.some((item) => item.scope !== "global")) {
            entry.invalidatesScoped = opInvalidates
              .filter((item) => item.scope !== "global")
              .map((item) => ({ tag: item.tag, scope: item.scope }))
              .sort((left, right) => left.tag.localeCompare(right.tag));
          }
        }
        operations[operation.id] = entry as ExtensionJsonObject;
      }
      return Object.keys(operations).length > 0 ? { operations } : undefined;
    },
    projectContract: (context) => {
      const operations: Record<string, ExtensionJsonObject> = {};
      for (const node of context.graph.operations) {
        const projected = readOperationCacheGraph(node);
        if (!projected) continue;
        const entry: Record<string, unknown> = {};
        if (projected.cache) {
          entry.cache = {
            ttlMs: projected.cache.ttlMs,
            scope: projected.cache.scope,
            tags: [...projected.cache.tags],
            cacheControl: projected.cache.cacheControl,
          };
        }
        if (projected.invalidates && projected.invalidates.length > 0) {
          entry.invalidates = [...projected.invalidates];
        }
        if (Object.keys(entry).length > 0) {
          operations[node.id] = entry as ExtensionJsonObject;
        }
      }
      return Object.keys(operations).length > 0 ? { operations } : undefined;
    },
    wrapExecution: async (
      { app, operation, input, context, resolveProvider, executorStore },
      next,
    ) => {
      const prepared = await prepareCache(
        app,
        operation,
        input,
        context,
        resolveProvider,
        versionsStore(executorStore),
      );
      if (!prepared) return await next();

      const stored = await prepared.backend.get(prepared.key);
      if (isCachedOperationResult(stored)) {
        return Object.freeze({
          ok: true as const,
          status: stored.status,
          data: stored.data,
          requestId: context.requestId,
          ...(stored.headers ? { headers: stored.headers } : {}),
          extensions: Object.freeze({
            [CACHE_EXTENSION_ID]: Object.freeze({
              status: "hit" as const,
              cacheControl: prepared.cacheControl,
            }),
          }),
        });
      }
      const gate = prepared.backend.singleFlight
        ? prepared.backend.singleFlight.bind(prepared.backend)
        : singleFlightStore(executorStore);
      return await gate(prepared.key, async () => {
        const result = await next();
        if (!result.ok) return result;
        await prepared.backend.set(
          prepared.key,
          {
            status: result.status,
            data: result.data,
            ...(result.headers ? { headers: result.headers } : {}),
          },
          { ttlMs: prepared.ttlMs, ...(prepared.tags.length > 0 ? { tags: prepared.tags } : {}) },
        );
        return Object.freeze({
          ...result,
          extensions: Object.freeze({
            ...(result.extensions ?? {}),
            [CACHE_EXTENSION_ID]: Object.freeze({
              status: "miss" as const,
              cacheControl: prepared.cacheControl,
            }),
          }),
        });
      });
    },
    wrapTransaction: async ({ operation, input, context, scope, resolveProvider }, next) => {
      const result = await next();
      await recordCacheInvalidation(operation, input, context, scope, resolveProvider);
      return result;
    },
  });
}

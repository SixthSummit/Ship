import type { OperationActor, OperationActorInput, OperationIdentity } from "./actor.js";
import { isOperationActor, isOperationIdentity, normalizeOperationActor } from "./actor.js";
import type { CompiledApplication } from "./application.js";
import {
  type DependencyBindings,
  isExtensionDependencyToken,
  isUnitOfWork,
  isUnitOfWorkDependencyToken,
  type UnitOfWork,
} from "./dependency.js";
import type { AnyKernelExtension } from "./extension.js";
import type { IdempotencyStore, StoredIdempotentResult } from "./idempotency.js";
import { isIdempotencyStore, isStoredIdempotentResult } from "./idempotency.js";
import type { AnyModule } from "./module.js";
import type {
  AnyOperation,
  InferOperationOutputs,
  InferOperationRawInput,
  OperationInputSchemas,
  OperationOutputSchemas,
  OperationStream,
} from "./operation.js";
import { isExplicitOperationResponse, transactionMode, transactionPolicy } from "./operation.js";
import type { OperationErrorDefinition, OperationErrorDetails } from "./operation-error.js";
import { OperationFailure, validateOperationFailureHeaders } from "./operation-error.js";
import { createOutboxWriter, isOutboxBackend, isOutboxDependencyToken } from "./outbox.js";
import type { AnyProvider } from "./provider.js";
import type { RuntimeSchema, SchemaIssue } from "./schema.js";

export interface OperationRunOptions {
  /** An actor without `kind` (built on ship-core 1.0) runs as a human actor. */
  readonly actor?: OperationActorInput;
  readonly identity?: OperationIdentity;
  readonly requestId?: string;
  readonly signal?: AbortSignal;
  /** Receives validated frames from a streaming operation; required for stream operations. */
  readonly stream?: OperationStreamSink;
}

/** Adapter-owned frame receiver. `write` resolves once the frame has been accepted downstream. */
export interface OperationStreamSink {
  readonly write: (frame: unknown) => void | Promise<void>;
}

export interface ValidationIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
  readonly code?: string;
}

export interface OperationSuccessResult<TStatus extends number = number, TData = unknown> {
  readonly ok: true;
  readonly status: TStatus;
  readonly data: TData;
  readonly requestId: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Extension-owned execution metadata attached by `wrapExecution` or `wrapTransaction`. */
  readonly extensions?: Readonly<Record<string, unknown>>;
  /** Present when the executor replayed a stored idempotent result instead of running the handler. */
  readonly replayed?: true;
  /**
   * Present only on operations that declare a transaction retry policy: how
   * many transactions the executor opened, including the one that produced
   * this result. Telemetry attribute `ship.operation.transaction.attempts`.
   */
  readonly attempts?: number;
}

export interface OperationErrorPayload<TCode extends string = string, TDetails = unknown> {
  readonly code: TCode;
  readonly message: string;
  readonly details?: TDetails;
}

export interface OperationFailureResult<
  TStatus extends number = number,
  TCode extends string = string,
  TDetails = unknown,
> {
  readonly ok: false;
  readonly status: TStatus;
  readonly error: OperationErrorPayload<TCode, TDetails>;
  readonly requestId: string;
  /** Only headers declared by the matching application error may appear here. */
  readonly headers?: Readonly<Record<string, string>>;
  /** As on {@link OperationSuccessResult}: transactions opened under a declared retry policy. */
  readonly attempts?: number;
}

export type FrameworkOperationFailure =
  | OperationFailureResult<400, "VALIDATION_ERROR", { readonly issues: readonly ValidationIssue[] }>
  | OperationFailureResult<401, "AUTHENTICATION_ERROR">
  | OperationFailureResult<
      403,
      "AUTHORIZATION_ERROR",
      {
        readonly requiredPermissions: readonly string[];
        readonly requiredActorKind?: "system" | "provider";
      }
    >
  | OperationFailureResult<409, "IDEMPOTENT_IN_FLIGHT", { readonly idempotencyKey: string }>;

type OperationFromApp<
  TApp extends CompiledApplication<string, readonly AnyModule[]>,
  TId extends keyof TApp["operationById"],
> = TApp["operationById"][TId];

export type OperationId<TApp extends CompiledApplication<string, readonly AnyModule[]>> = Extract<
  keyof TApp["operationById"],
  string
>;

export type OperationRawInput<TOperation> = TOperation extends {
  readonly input: infer TInput extends OperationInputSchemas;
}
  ? InferOperationRawInput<TInput>
  : never;

type OperationSuccessResults<TOperation> = TOperation extends {
  readonly output: infer TOutput extends OperationOutputSchemas;
}
  ? {
      [TStatus in keyof InferOperationOutputs<TOutput>]: TStatus extends number
        ? OperationSuccessResult<TStatus, InferOperationOutputs<TOutput>[TStatus]>
        : never;
    }[keyof InferOperationOutputs<TOutput>]
  : never;

type DeclaredFailureResult<TError> =
  TError extends OperationErrorDefinition<infer TCode, infer TStatus, infer _TDetails>
    ? OperationFailureResult<TStatus, TCode, OperationErrorDetails<TError>>
    : never;

type OperationDeclaredFailures<TOperation> = TOperation extends {
  readonly errors: infer TErrors extends readonly OperationErrorDefinition[];
}
  ? DeclaredFailureResult<TErrors[number]>
  : never;

export type OperationExecutionResult<TOperation> =
  | OperationSuccessResults<TOperation>
  | OperationDeclaredFailures<TOperation>
  | FrameworkOperationFailure;

/**
 * The result `tryRun()` returns where `run()` would have thrown: the same
 * `500 INTERNAL_SERVER_ERROR` envelope the HTTP adapter answers with, plus the
 * typed {@link OperationExecutionError} for logging. `details` carries only
 * the diagnostic code and operation id; the cause never reaches a client.
 */
export interface OperationExecutionFailure
  extends OperationFailureResult<
    500,
    "INTERNAL_SERVER_ERROR",
    { readonly code: OperationExecutionDiagnosticCode; readonly operationId: string }
  > {
  readonly cause: OperationExecutionError;
}

export interface ApplicationExecutor<
  TApp extends CompiledApplication<string, readonly AnyModule[]>,
> {
  /**
   * Executes an operation. Declared outcomes (successes, declared failures,
   * access and validation failures) come back as results. Anything else, an
   * unexpected handler throw, a provider that failed to initialize, an
   * undeclared error, an aborted signal, is a framework defect or an
   * infrastructure fault and is thrown as a typed
   * {@link OperationExecutionError} so it reaches the caller's error path.
   */
  run<TId extends OperationId<TApp>>(
    operationId: TId,
    input: OperationRawInput<OperationFromApp<TApp, TId>>,
    options?: OperationRunOptions,
  ): Promise<OperationExecutionResult<OperationFromApp<TApp, TId>>>;
  /**
   * `run()` for call sites that have no error path of their own, such as a
   * legacy bridge that must answer every call with a result. The typed throw
   * is returned as an {@link OperationExecutionFailure} carrying the HTTP
   * adapter's 500 envelope and the original error; nothing else changes.
   */
  tryRun<TId extends OperationId<TApp>>(
    operationId: TId,
    input: OperationRawInput<OperationFromApp<TApp, TId>>,
    options?: OperationRunOptions,
  ): Promise<OperationExecutionResult<OperationFromApp<TApp, TId>> | OperationExecutionFailure>;
}

/** Shapes a thrown execution error as the 500 envelope the HTTP adapter answers with. */
export function operationExecutionFailure(
  error: OperationExecutionError,
  requestId: string,
): OperationExecutionFailure {
  return Object.freeze({
    ok: false as const,
    status: 500 as const,
    error: Object.freeze({
      code: "INTERNAL_SERVER_ERROR" as const,
      message: "An unexpected error occurred",
      details: Object.freeze({ code: error.code, operationId: error.operationId }),
    }),
    requestId,
    cause: error,
  });
}

export type OperationExecutionDiagnosticCode =
  | "SHIP_OPERATION_NOT_FOUND"
  | "SHIP_OPERATION_ABORTED"
  | "SHIP_OPERATION_CONTEXT_INVALID"
  | "SHIP_PROVIDER_NOT_FOUND"
  | "SHIP_PROVIDER_INITIALIZATION_FAILED"
  | "SHIP_OPERATION_UNIT_OF_WORK_INVALID"
  | "SHIP_OPERATION_UNIT_OF_WORK_SCOPE_MISSING"
  | "SHIP_OPERATION_TRANSACTION_FAILED"
  | "SHIP_OPERATION_INPUT_SCHEMA_FAILED"
  | "SHIP_OPERATION_RESPONSE_STATUS_UNDECLARED"
  | "SHIP_OPERATION_OUTPUT_SCHEMA_FAILED"
  | "SHIP_OPERATION_OUTPUT_INVALID"
  | "SHIP_OPERATION_ERROR_UNDECLARED"
  | "SHIP_OPERATION_ERROR_SCHEMA_FAILED"
  | "SHIP_OPERATION_ERROR_DETAILS_INVALID"
  | "SHIP_OPERATION_ERROR_HEADERS_INVALID"
  | "SHIP_OPERATION_IDEMPOTENCY_KEY_INVALID"
  | "SHIP_OPERATION_IDEMPOTENCY_STORE_INVALID"
  | "SHIP_OPERATION_IDEMPOTENCY_RESULT_MISSING"
  | "SHIP_OPERATION_IDEMPOTENCY_STORE_UNAVAILABLE"
  | "SHIP_OPERATION_OUTBOX_BACKEND_INVALID"
  | "SHIP_OPERATION_OUTBOX_SCOPE_MISSING"
  | "SHIP_OPERATION_HANDLER_FAILED"
  | "SHIP_OPERATION_STREAM_SINK_MISSING"
  | "SHIP_OPERATION_STREAM_FRAME_SCHEMA_FAILED"
  | "SHIP_OPERATION_STREAM_FRAME_INVALID"
  | "SHIP_OPERATION_STREAM_CLOSED"
  | "SHIP_OPERATION_EXTENSION_BIND_FAILED"
  | "SHIP_OPERATION_EXTENSION_FAILED"
  | (string & {});

export class OperationExecutionError extends Error {
  readonly code: OperationExecutionDiagnosticCode;
  readonly operationId: string;
  readonly providerId?: string;
  readonly issues?: readonly ValidationIssue[];

  constructor(
    code: OperationExecutionDiagnosticCode,
    message: string,
    options: {
      readonly operationId: string;
      readonly providerId?: string;
      readonly issues?: readonly ValidationIssue[];
      readonly cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "OperationExecutionError";
    this.code = code;
    this.operationId = options.operationId;
    this.providerId = options.providerId;
    this.issues = options.issues;
  }
}

export type OutputValidationMode = "strict" | "shadow" | "strict-in-dev";

export interface OutputValidationMismatchEvent {
  readonly operationId: string;
  readonly status: number;
  readonly requestId: string;
  readonly issues: readonly ValidationIssue[];
  readonly mode: "strict" | "shadow";
}

export interface DevelopmentDiagnosticGuardOptions {
  /** Override for `process.env.NODE_ENV` (used in tests and non-Node runtimes). */
  readonly nodeEnv?: string;
}

export interface CreateExecutorOptions {
  /**
   * Controls runtime output schema validation on operation success results.
   *
   * - `"strict"` (default): throws `SHIP_OPERATION_OUTPUT_INVALID` on mismatch.
   * - `"shadow"`: reports mismatches via `onOutputValidationMismatch` without failing requests.
   * - `"strict-in-dev"`: enforces `"strict"` outside production and falls back to `"shadow"`
   *   when `NODE_ENV === "production"`.
   */
  readonly outputValidation?: OutputValidationMode;
  /** Observer invoked inside a `try/catch` whenever output validation finds schema issues. */
  readonly onOutputValidationMismatch?: (event: OutputValidationMismatchEvent) => void;
  /** Override for `process.env.NODE_ENV` when evaluating `"strict-in-dev"`. */
  readonly nodeEnv?: string;
}

interface ResolvedOutputValidationPolicy {
  readonly mode: "strict" | "shadow";
  readonly onMismatch?: (event: OutputValidationMismatchEvent) => void;
}

const TRUTHY_FLAG_VALUES = new Set(["1", "true", "yes", "on"]);

/**
 * Code-level guard ensuring development-only diagnostics can never be enabled
 * in production by a stray environment flag.
 */
export function isDevelopmentDiagnosticEnabled(
  flag: boolean | string | undefined,
  options: DevelopmentDiagnosticGuardOptions = {},
): boolean {
  const nodeEnv =
    options.nodeEnv !== undefined
      ? options.nodeEnv
      : typeof process !== "undefined"
        ? process.env?.NODE_ENV
        : undefined;
  if (nodeEnv === "production") return false;
  if (typeof flag === "boolean") return flag;
  if (typeof flag === "string") return TRUTHY_FLAG_VALUES.has(flag.trim().toLowerCase());
  return false;
}

function resolveOutputValidationPolicy(
  options: CreateExecutorOptions,
): ResolvedOutputValidationPolicy {
  const configured = options.outputValidation ?? "strict";
  const mode: "strict" | "shadow" =
    configured === "strict-in-dev"
      ? isDevelopmentDiagnosticEnabled(true, { nodeEnv: options.nodeEnv })
        ? "strict"
        : "shadow"
      : configured;
  return {
    mode,
    ...(options.onOutputValidationMismatch
      ? { onMismatch: options.onOutputValidationMismatch }
      : {}),
  };
}

export function createExecutor<
  const TApp extends CompiledApplication<string, readonly AnyModule[]>,
>(app: TApp, options: CreateExecutorOptions = {}): ApplicationExecutor<TApp> {
  const outputPolicy = resolveOutputValidationPolicy(options);
  const singletonProviders = new Map<string, Promise<unknown>>();
  const extensionStores = new Map<string, Map<string, unknown>>();
  const storeForExtension = (extensionId: string): Map<string, unknown> => {
    const existing = extensionStores.get(extensionId);
    if (existing) return existing;
    const created = new Map<string, unknown>();
    extensionStores.set(extensionId, created);
    return created;
  };

  const run = async (
    operationId: string,
    rawInput: unknown,
    options: OperationRunOptions = {},
  ): Promise<OperationSuccessResult | OperationFailureResult> => {
    const operation = Reflect.get(app.operationById, operationId) as AnyOperation | undefined;
    if (!operation) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_NOT_FOUND",
        `operation ${JSON.stringify(operationId)} is not part of application ${JSON.stringify(app.id)}`,
        { operationId },
      );
    }

    throwIfAborted(operationId, options.signal);
    if (options.identity !== undefined && !isOperationIdentity(options.identity)) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_CONTEXT_INVALID",
        `operation ${JSON.stringify(operationId)} received an invalid verified identity`,
        { operationId },
      );
    }
    const requestId = options.requestId?.trim() || globalThis.crypto.randomUUID();
    // Normalise before the access check so a kind-less actor is a human actor
    // rather than "unauthenticated". An unrecognisable value stays as given and
    // fails the check exactly as before.
    const actor =
      options.actor === undefined
        ? undefined
        : (normalizeOperationActor(options.actor) ?? (options.actor as OperationActor));
    const accessFailure = checkOperationAccess(operation, actor, requestId);
    if (accessFailure) return accessFailure;

    const parsedInput = await parseInput(operation, rawInput);
    if (!parsedInput.ok) return { ...parsedInput.failure, requestId };
    throwIfAborted(operationId, options.signal);

    const stream = createStreamArguments(operation, options);
    const operationProviders = new Map<string, Promise<unknown>>();
    const context = Object.freeze({
      requestId,
      ...(actor ? { actor } : {}),
      ...(options.identity ? { identity: options.identity } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    return await runOperation(operation, parsedInput.value, context, operationProviders, stream);
  };

  const runOperation = async (
    operation: AnyOperation,
    input: Readonly<Record<string, unknown>>,
    context: Readonly<{
      requestId: string;
      actor?: OperationActor;
      identity?: OperationIdentity;
      signal?: AbortSignal;
    }>,
    operationProviders: Map<string, Promise<unknown>>,
    stream: StreamArguments | undefined,
  ): Promise<OperationSuccessResult | OperationFailureResult> => {
    const operationId = operation.id;
    const requestId = context.requestId;
    const parsedInput = { value: input };
    /** Set only when the operation declares a transaction retry policy. */
    let transactionAttempts: number | undefined;
    try {
      const runInside = async (
        idempotency: PreparedIdempotency | undefined,
      ): Promise<OperationSuccessResult | OperationFailureResult> => {
        if (transactionMode(operation) === "none") {
          return await runWithIdempotency(operation, idempotency, undefined, requestId, () =>
            invokeOperation(
              app,
              operation,
              parsedInput.value,
              context,
              operationProviders,
              singletonProviders,
              outputPolicy,
              undefined,
              stream,
            ),
          );
        }

        const unitOfWorkToken = Object.values(operation.dependencies).find((token) =>
          isUnitOfWorkDependencyToken(token),
        );
        if (!unitOfWorkToken) {
          throw new OperationExecutionError(
            "SHIP_OPERATION_UNIT_OF_WORK_SCOPE_MISSING",
            `transactional operation ${JSON.stringify(operation.id)} has no unit-of-work dependency after compilation`,
            { operationId: operation.id },
          );
        }
        const controller = await resolveProvider(
          app,
          operation,
          unitOfWorkToken.id,
          operationProviders,
          singletonProviders,
        );
        if (!isUnitOfWork(controller) || controller.id !== unitOfWorkToken.id) {
          throw new OperationExecutionError(
            "SHIP_OPERATION_UNIT_OF_WORK_INVALID",
            `provider ${JSON.stringify(unitOfWorkToken.id)} did not create its declared unit-of-work controller`,
            { operationId: operation.id, providerId: unitOfWorkToken.id },
          );
        }

        const policy = transactionPolicy(operation);
        const makeWork = (attemptNumber: number) => (capabilities: unknown) =>
          runWithIdempotency(
            operation,
            idempotency,
            capabilities as object,
            requestId,
            async () => {
              const scope =
                typeof capabilities === "object" && capabilities !== null
                  ? capabilities
                  : Object.freeze({});
              const invoke = (): Promise<OperationSuccessResult> =>
                invokeOperation(
                  app,
                  operation,
                  parsedInput.value,
                  context,
                  operationProviders,
                  singletonProviders,
                  outputPolicy,
                  new Map([[unitOfWorkToken.id, capabilities]]),
                  stream,
                );
              const wrappedInvoke = appExtensions(app)
                .filter(
                  (
                    extension,
                  ): extension is AnyKernelExtension & {
                    readonly wrapTransaction: NonNullable<AnyKernelExtension["wrapTransaction"]>;
                  } => typeof extension.wrapTransaction === "function",
                )
                .reduceRight<() => Promise<OperationSuccessResult>>(
                  (next, extension) => async () => {
                    try {
                      return await extension.wrapTransaction(
                        {
                          app,
                          operation,
                          input: parsedInput.value,
                          context,
                          state: extensionStateFor(app, extension.id) as never,
                          getExtensionState: (id) => extensionStateFor(app, id),
                          resolveProvider: (providerId) =>
                            resolveProvider(
                              app,
                              operation,
                              providerId,
                              operationProviders,
                              singletonProviders,
                            ),
                          executorStore: storeForExtension(extension.id),
                          scope,
                          transactionMode: policy.mode as "read" | "write",
                          attempt: attemptNumber,
                        },
                        next,
                      );
                    } catch (error) {
                      if (
                        error instanceof OperationExecutionError ||
                        error instanceof OperationFailure
                      ) {
                        throw error;
                      }
                      throw new OperationExecutionError(
                        "SHIP_OPERATION_EXTENSION_FAILED",
                        `extension ${JSON.stringify(extension.id)} wrapTransaction failed while running operation ${JSON.stringify(operation.id)}`,
                        { operationId: operation.id, cause: error },
                      );
                    }
                  },
                  invoke,
                );
              return await wrappedInvoke();
            },
          );
        // Only a non-default isolation level reaches the unit of work. The
        // default keeps the two-argument call, so a unit of work written or
        // doubled against that form sees exactly what it did before.
        const attempt = (
          attemptNumber: number,
        ): Promise<OperationSuccessResult | OperationFailureResult> => {
          const work = makeWork(attemptNumber);
          return policy.isolation === "read committed"
            ? controller.run(policy.mode as "read" | "write", work)
            : controller.run(policy.mode as "read" | "write", work, {
                isolation: policy.isolation,
              });
        };

        // Each attempt opens a fresh unit of work. The handler, its idempotency
        // claim and its outbox and invalidation intents all live inside that
        // transaction, so a rolled-back attempt leaves nothing behind and
        // every effect runs once, after the attempt that commits.
        for (let attempts = 1; ; attempts += 1) {
          try {
            const result = await attempt(attempts);
            if (!policy.retry) return result;
            transactionAttempts = attempts;
            return Object.freeze({ ...result, attempts });
          } catch (error) {
            if (policy.retry) transactionAttempts = attempts;
            if (
              policy.retry &&
              attempts < policy.retry.attempts &&
              !context.signal?.aborted &&
              retryReason(error, policy.retry.on, controller) !== undefined
            ) {
              await transactionRetryDelay(attempts, context.signal);
              continue;
            }
            if (error instanceof OperationExecutionError || error instanceof OperationFailure) {
              throw error;
            }
            throw new OperationExecutionError(
              "SHIP_OPERATION_TRANSACTION_FAILED",
              `transaction failed while running operation ${JSON.stringify(operation.id)}`,
              { operationId: operation.id, providerId: unitOfWorkToken.id, cause: error },
            );
          }
        }
      };

      const coreExecute = async (): Promise<OperationSuccessResult | OperationFailureResult> => {
        try {
          const idempotency = await prepareIdempotency(
            app,
            operation,
            parsedInput.value,
            operationProviders,
            singletonProviders,
          );
          return await runInside(idempotency);
        } catch (error) {
          if (error instanceof OperationFailure) {
            const failure = await handleDeclaredFailure(operation, error, requestId);
            return transactionAttempts === undefined
              ? failure
              : Object.freeze({ ...failure, attempts: transactionAttempts });
          }
          throw error;
        }
      };

      const executionWrappers = appExtensions(app).filter(
        (
          extension,
        ): extension is AnyKernelExtension & {
          readonly wrapExecution: NonNullable<AnyKernelExtension["wrapExecution"]>;
        } => typeof extension.wrapExecution === "function",
      );
      if (executionWrappers.length === 0) return await coreExecute();

      const wrappedExecute = executionWrappers.reduceRight<
        () => Promise<OperationSuccessResult | OperationFailureResult>
      >(
        (next, extension) => async () => {
          try {
            return await extension.wrapExecution(
              {
                app,
                operation,
                input: parsedInput.value,
                context,
                state: extensionStateFor(app, extension.id) as never,
                getExtensionState: (id) => extensionStateFor(app, id),
                resolveProvider: (providerId) =>
                  resolveProvider(
                    app,
                    operation,
                    providerId,
                    operationProviders,
                    singletonProviders,
                  ),
                executorStore: storeForExtension(extension.id),
              },
              next,
            );
          } catch (error) {
            if (error instanceof OperationExecutionError || error instanceof OperationFailure) {
              throw error;
            }
            throw new OperationExecutionError(
              "SHIP_OPERATION_EXTENSION_FAILED",
              `extension ${JSON.stringify(extension.id)} wrapExecution failed while running operation ${JSON.stringify(operation.id)}`,
              { operationId: operation.id, cause: error },
            );
          }
        },
        coreExecute,
      );
      return await wrappedExecute();
    } catch (error) {
      if (error instanceof OperationExecutionError) throw error;
      if (error instanceof OperationFailure) {
        const failure = await handleDeclaredFailure(operation, error, requestId);
        return transactionAttempts === undefined
          ? failure
          : Object.freeze({ ...failure, attempts: transactionAttempts });
      }
      throw new OperationExecutionError(
        "SHIP_OPERATION_HANDLER_FAILED",
        `operation ${JSON.stringify(operationId)} handler failed`,
        { operationId, cause: error },
      );
    }
  };

  const tryRun = async (
    operationId: string,
    rawInput: unknown,
    options: OperationRunOptions = {},
  ): Promise<OperationSuccessResult | OperationFailureResult | OperationExecutionFailure> => {
    // Settle the request id here so the failure envelope and the run agree on it.
    const requestId = options.requestId?.trim() || globalThis.crypto.randomUUID();
    try {
      return await run(operationId, rawInput, { ...options, requestId });
    } catch (error) {
      if (error instanceof OperationExecutionError) {
        return operationExecutionFailure(error, requestId);
      }
      throw error;
    }
  };

  return Object.freeze({ run, tryRun }) as ApplicationExecutor<TApp>;
}

async function invokeOperation(
  app: CompiledApplication<string, readonly AnyModule[]>,
  operation: AnyOperation,
  input: Readonly<Record<string, unknown>>,
  context: Readonly<{
    requestId: string;
    actor?: OperationActor;
    identity?: OperationIdentity;
    signal?: AbortSignal;
  }>,
  operationProviders: Map<string, Promise<unknown>>,
  singletonProviders: Map<string, Promise<unknown>>,
  outputPolicy: ResolvedOutputValidationPolicy,
  scopedCapabilities?: ReadonlyMap<string, unknown>,
  stream?: StreamArguments,
): Promise<OperationSuccessResult> {
  const services = await resolveBindings(
    app,
    operation,
    operation.dependencies,
    operationProviders,
    singletonProviders,
    scopedCapabilities,
  );
  throwIfAborted(operation.id, context.signal);

  const handler = operation.handler as (arguments_: {
    readonly input: Readonly<Record<string, unknown>>;
    readonly services: Readonly<Record<string, unknown>>;
    readonly context: typeof context;
    readonly stream?: OperationStream;
  }) => unknown | Promise<unknown>;
  let handlerResult: unknown;
  try {
    handlerResult = await handler({
      input,
      services,
      context,
      ...(stream ? { stream: stream.handlerStream } : {}),
    });
  } catch (error) {
    if (error instanceof OperationExecutionError || error instanceof OperationFailure) throw error;
    throw new OperationExecutionError(
      "SHIP_OPERATION_HANDLER_FAILED",
      `operation ${JSON.stringify(operation.id)} handler failed`,
      { operationId: operation.id, cause: error },
    );
  } finally {
    stream?.close();
  }
  throwIfAborted(operation.id, context.signal);
  const result = await validateSuccess(operation, handlerResult, context.requestId, outputPolicy);
  throwIfAborted(operation.id, context.signal);
  return result;
}

interface StreamArguments {
  readonly handlerStream: OperationStream;
  readonly close: () => void;
}

function createStreamArguments(
  operation: AnyOperation,
  options: OperationRunOptions,
): StreamArguments | undefined {
  const response = operation.transport?.response;
  if (response?.mode !== "stream") {
    if (options.stream !== undefined) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_CONTEXT_INVALID",
        `operation ${JSON.stringify(operation.id)} received a stream sink but does not declare a streaming response`,
        { operationId: operation.id },
      );
    }
    return undefined;
  }
  const sink = options.stream;
  if (typeof sink?.write !== "function") {
    throw new OperationExecutionError(
      "SHIP_OPERATION_STREAM_SINK_MISSING",
      `streaming operation ${JSON.stringify(operation.id)} requires a stream sink`,
      { operationId: operation.id },
    );
  }
  const signal = options.signal ?? new AbortController().signal;
  let closed = false;
  const emit = async (frame: unknown): Promise<void> => {
    if (closed) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_STREAM_CLOSED",
        `operation ${JSON.stringify(operation.id)} emitted a frame after its handler returned`,
        { operationId: operation.id },
      );
    }
    let result;
    try {
      result = await response.frame["~standard"].validate(frame);
    } catch (error) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_STREAM_FRAME_SCHEMA_FAILED",
        `frame schema threw while validating operation ${JSON.stringify(operation.id)}`,
        { operationId: operation.id, cause: error },
      );
    }
    if ("issues" in result && result.issues !== undefined) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_STREAM_FRAME_INVALID",
        `operation ${JSON.stringify(operation.id)} emitted a frame that does not match its frame schema`,
        { operationId: operation.id, issues: result.issues.map((issue) => normalizeIssue(issue)) },
      );
    }
    await sink.write(result.value);
  };
  return {
    handlerStream: Object.freeze({ emit, signal }),
    close: () => {
      closed = true;
    },
  };
}

export function checkOperationAccess(
  operation: AnyOperation,
  actor: OperationActor | undefined,
  requestId: string,
): FrameworkOperationFailure | undefined {
  if (operation.access.kind === "public" || operation.access.kind === "optional-identity") {
    return undefined;
  }
  if (!isOperationActor(actor)) {
    return {
      ok: false,
      status: 401,
      error: { code: "AUTHENTICATION_ERROR", message: "Authentication required" },
      requestId,
    };
  }
  if (operation.access.kind === "authenticated") return undefined;
  if (operation.access.kind === "system") {
    return actor.kind === "system" ? undefined : kindDenied(operation, requestId);
  }
  if (operation.access.kind === "provider") {
    return actor.kind === "provider" && actor.provider === operation.access.provider
      ? undefined
      : kindDenied(operation, requestId);
  }

  const permissions = actor.permissions ?? new Set<string>();
  const allowed =
    operation.access.mode === "all"
      ? operation.access.permissions.every((permission) => permissions.has(permission))
      : operation.access.permissions.some((permission) => permissions.has(permission));
  if (allowed) return undefined;

  return {
    ok: false,
    status: 403,
    error: {
      code: "AUTHORIZATION_ERROR",
      message: "Permission denied",
      details: { requiredPermissions: operation.access.permissions },
    },
    requestId,
  };
}

function kindDenied(operation: AnyOperation, requestId: string): FrameworkOperationFailure {
  const access = operation.access as { readonly kind: "system" | "provider" };
  return {
    ok: false,
    status: 403,
    error: {
      code: "AUTHORIZATION_ERROR",
      message: `Operation requires a ${access.kind} actor`,
      details: { requiredPermissions: [], requiredActorKind: access.kind },
    },
    requestId,
  };
}

async function parseInput(
  operation: AnyOperation,
  rawInput: unknown,
): Promise<
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly failure: Omit<FrameworkOperationFailure, "requestId"> }
> {
  const issues: ValidationIssue[] = [];
  const parsed: Record<string, unknown> = {};
  const inputRecord = isRecord(rawInput) ? rawInput : {};

  if (!isRecord(rawInput)) {
    issues.push({ path: [], message: "Operation input must be an object", code: "invalid_type" });
  } else {
    for (const key of Object.keys(rawInput).sort()) {
      if (!Object.hasOwn(operation.input, key)) {
        issues.push({
          path: [key],
          message: `Unknown operation input location ${JSON.stringify(key)}`,
          code: "unrecognized_location",
        });
      }
    }
  }

  for (const [name, schema] of Object.entries(operation.input).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    let result;
    try {
      result = await schema["~standard"].validate(Reflect.get(inputRecord, name));
    } catch (error) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_INPUT_SCHEMA_FAILED",
        `input schema ${JSON.stringify(name)} threw while validating operation ${JSON.stringify(operation.id)}`,
        { operationId: operation.id, cause: error },
      );
    }

    if ("issues" in result && result.issues !== undefined) {
      issues.push(...result.issues.map((issue) => normalizeIssue(issue, name)));
    } else {
      parsed[name] = result.value;
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      failure: {
        ok: false,
        status: 400,
        error: {
          code: "VALIDATION_ERROR",
          message: "Request validation failed",
          details: { issues: Object.freeze(issues) },
        },
      },
    };
  }

  return { ok: true, value: Object.freeze(parsed) };
}

async function validateSuccess(
  operation: AnyOperation,
  handlerResult: unknown,
  requestId: string,
  outputPolicy: ResolvedOutputValidationPolicy,
): Promise<OperationSuccessResult> {
  const explicit = isExplicitOperationResponse(handlerResult);
  const status = explicit ? handlerResult.status : operation.successStatus;
  const body = explicit ? handlerResult.body : handlerResult;
  const schema = Reflect.get(operation.output, status) as RuntimeSchema | undefined;

  if (!schema) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_RESPONSE_STATUS_UNDECLARED",
      `operation ${JSON.stringify(operation.id)} returned undeclared success status ${status}`,
      { operationId: operation.id },
    );
  }

  if (operation.transport?.metadata?.response === "redirect") {
    const location = explicit ? handlerResult.headers?.location : undefined;
    if (body !== undefined || !isSafeRedirectLocation(location)) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_OUTPUT_INVALID",
        `operation ${JSON.stringify(operation.id)} must return an empty redirect with a safe Location header`,
        { operationId: operation.id },
      );
    }
  }

  let result;
  try {
    result = await schema["~standard"].validate(body);
  } catch (error) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_OUTPUT_SCHEMA_FAILED",
      `output schema for status ${status} threw while validating operation ${JSON.stringify(operation.id)}`,
      { operationId: operation.id, cause: error },
    );
  }
  if ("issues" in result && result.issues !== undefined) {
    const issues = Object.freeze(result.issues.map((issue) => normalizeIssue(issue)));
    if (outputPolicy.onMismatch) {
      try {
        outputPolicy.onMismatch(
          Object.freeze({
            operationId: operation.id,
            status,
            requestId,
            issues,
            mode: outputPolicy.mode,
          }),
        );
      } catch {
        // Diagnostic reporters must never break the request path.
      }
    }
    if (outputPolicy.mode === "shadow") {
      return Object.freeze({
        ok: true,
        status,
        data: body,
        requestId,
        ...(explicit && handlerResult.headers ? { headers: handlerResult.headers } : {}),
      });
    }
    throw new OperationExecutionError(
      "SHIP_OPERATION_OUTPUT_INVALID",
      `operation ${JSON.stringify(operation.id)} returned data that does not match status ${status}`,
      { operationId: operation.id, issues },
    );
  }
  if (operation.transport?.metadata?.response === "redirect" && result.value !== undefined) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_OUTPUT_INVALID",
      `operation ${JSON.stringify(operation.id)} redirect schema must produce no body`,
      { operationId: operation.id },
    );
  }

  return Object.freeze({
    ok: true,
    status,
    data: result.value,
    requestId,
    ...(explicit && handlerResult.headers ? { headers: handlerResult.headers } : {}),
  });
}

function isSafeRedirectLocation(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim() ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    return false;
  if (value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) return true;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

async function handleDeclaredFailure(
  operation: AnyOperation,
  failure: OperationFailure,
  requestId: string,
): Promise<OperationFailureResult> {
  const definition = operation.errors.find((candidate) => candidate.code === failure.code);
  if (!definition) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_ERROR_UNDECLARED",
      `operation ${JSON.stringify(operation.id)} raised undeclared error ${JSON.stringify(failure.code)}`,
      { operationId: operation.id, cause: failure },
    );
  }
  if (failure.definition.status !== definition.status) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_ERROR_UNDECLARED",
      `operation ${JSON.stringify(operation.id)} raised error ${JSON.stringify(failure.code)} with an undeclared status`,
      { operationId: operation.id, cause: failure },
    );
  }

  let headers: Readonly<Record<string, string>> | undefined;
  try {
    headers = validateOperationFailureHeaders(definition, failure.headers);
  } catch (error) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_ERROR_HEADERS_INVALID",
      `operation ${JSON.stringify(operation.id)} raised ${JSON.stringify(failure.code)} with invalid headers`,
      { operationId: operation.id, cause: error },
    );
  }

  let details: unknown;
  if (definition.details) {
    let result;
    try {
      result = await definition.details["~standard"].validate(failure.details);
    } catch (error) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_ERROR_SCHEMA_FAILED",
        `details schema for ${JSON.stringify(failure.code)} threw while validating operation ${JSON.stringify(operation.id)}`,
        { operationId: operation.id, cause: error },
      );
    }
    if ("issues" in result && result.issues !== undefined) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_ERROR_DETAILS_INVALID",
        `operation ${JSON.stringify(operation.id)} raised ${JSON.stringify(failure.code)} with invalid details`,
        {
          operationId: operation.id,
          issues: result.issues.map((issue) => normalizeIssue(issue)),
          cause: failure,
        },
      );
    }
    details = result.value;
  }

  return Object.freeze({
    ok: false,
    status: definition.status,
    error: Object.freeze({
      code: definition.code,
      message: failure.message,
      ...(definition.details ? { details } : {}),
    }),
    requestId,
    ...(headers ? { headers } : {}),
  });
}

async function resolveBindings(
  app: CompiledApplication<string, readonly AnyModule[]>,
  operation: AnyOperation,
  bindings: DependencyBindings,
  operationProviders: Map<string, Promise<unknown>>,
  singletonProviders: Map<string, Promise<unknown>>,
  scopedCapabilities?: ReadonlyMap<string, unknown>,
): Promise<Readonly<Record<string, unknown>>> {
  const services: Record<string, unknown> = {};
  for (const [name, token] of Object.entries(bindings)) {
    if (isUnitOfWorkDependencyToken(token)) {
      if (!scopedCapabilities?.has(token.id)) {
        throw new OperationExecutionError(
          "SHIP_OPERATION_UNIT_OF_WORK_SCOPE_MISSING",
          `transaction capability ${JSON.stringify(token.id)} was requested outside its active unit of work`,
          { operationId: operation.id, providerId: token.id },
        );
      }
      services[name] = scopedCapabilities.get(token.id);
      continue;
    }
    if (isOutboxDependencyToken(token)) {
      const backend = await resolveProvider(
        app,
        operation,
        token.id,
        operationProviders,
        singletonProviders,
      );
      if (!isOutboxBackend(backend) || backend.outboxId !== token.outbox.id) {
        throw new OperationExecutionError(
          "SHIP_OPERATION_OUTBOX_BACKEND_INVALID",
          `provider ${JSON.stringify(token.id)} did not create an outbox backend for outbox ${JSON.stringify(token.outbox.id)}`,
          { operationId: operation.id, providerId: token.id },
        );
      }
      if (token.role === "backend") {
        services[name] = backend;
        continue;
      }
      const scope = scopedCapabilities?.values().next().value;
      if (typeof scope !== "object" || scope === null) {
        throw new OperationExecutionError(
          "SHIP_OPERATION_OUTBOX_SCOPE_MISSING",
          `outbox writer ${JSON.stringify(token.id)} was requested outside an active write transaction`,
          { operationId: operation.id, providerId: token.id },
        );
      }
      services[name] = createOutboxWriter(token.outbox, backend, scope);
      continue;
    }
    if (isExtensionDependencyToken(token)) {
      const extension = appExtensions(app).find((candidate) => candidate.id === token.extensionId);
      if (extension?.bindDependency) {
        const rawScope = scopedCapabilities?.values().next().value;
        const scope = typeof rawScope === "object" && rawScope !== null ? rawScope : undefined;
        try {
          services[name] = await extension.bindDependency({
            app,
            operation,
            name,
            token,
            state: extensionStateFor(app, extension.id) as never,
            getExtensionState: (id) => extensionStateFor(app, id),
            ...(scope ? { scope } : {}),
            resolveProvider: (providerId) =>
              resolveProvider(app, operation, providerId, operationProviders, singletonProviders),
          });
        } catch (error) {
          if (error instanceof OperationExecutionError || error instanceof OperationFailure) {
            throw error;
          }
          throw new OperationExecutionError(
            "SHIP_OPERATION_EXTENSION_BIND_FAILED",
            `extension ${JSON.stringify(extension.id)} failed to bind dependency ${JSON.stringify(token.id)} for operation ${JSON.stringify(operation.id)}`,
            { operationId: operation.id, providerId: token.providerId ?? token.id, cause: error },
          );
        }
        continue;
      }
      services[name] = await resolveProvider(
        app,
        operation,
        token.providerId ?? token.id,
        operationProviders,
        singletonProviders,
      );
      continue;
    }
    services[name] = await resolveProvider(
      app,
      operation,
      token.id,
      operationProviders,
      singletonProviders,
    );
  }
  return Object.freeze(services);
}

async function resolveProvider(
  app: CompiledApplication<string, readonly AnyModule[]>,
  operation: AnyOperation,
  providerId: string,
  operationProviders: Map<string, Promise<unknown>>,
  singletonProviders: Map<string, Promise<unknown>>,
): Promise<unknown> {
  const provider = Reflect.get(app.providerById, providerId) as AnyProvider | undefined;
  if (!provider) {
    throw new OperationExecutionError(
      "SHIP_PROVIDER_NOT_FOUND",
      `provider ${JSON.stringify(providerId)} disappeared after application compilation`,
      { operationId: operation.id, providerId },
    );
  }

  const cache = provider.lifetime === "singleton" ? singletonProviders : operationProviders;
  const cached = cache.get(providerId);
  if (cached) return cached;

  const created = (async () => {
    try {
      const services = await resolveBindings(
        app,
        operation,
        provider.dependencies,
        operationProviders,
        singletonProviders,
      );
      const create = provider.create as (arguments_: {
        readonly services: Readonly<Record<string, unknown>>;
      }) => unknown | Promise<unknown>;
      return await create({ services });
    } catch (error) {
      if (error instanceof OperationExecutionError) throw error;
      throw new OperationExecutionError(
        "SHIP_PROVIDER_INITIALIZATION_FAILED",
        `provider ${JSON.stringify(providerId)} failed while running operation ${JSON.stringify(operation.id)}`,
        { operationId: operation.id, providerId, cause: error },
      );
    }
  })();
  cache.set(providerId, created);

  try {
    return await created;
  } catch (error) {
    if (cache.get(providerId) === created) cache.delete(providerId);
    throw error;
  }
}

interface PreparedIdempotency {
  readonly store: IdempotencyStore;
  readonly key: string;
  readonly windowMs: number;
}

async function prepareIdempotency(
  app: CompiledApplication<string, readonly AnyModule[]>,
  operation: AnyOperation,
  input: Readonly<Record<string, unknown>>,
  operationProviders: Map<string, Promise<unknown>>,
  singletonProviders: Map<string, Promise<unknown>>,
): Promise<PreparedIdempotency | undefined> {
  const declaration = operation.idempotency;
  if (!declaration) return undefined;
  let key: unknown;
  try {
    key = (declaration.key as (input: unknown) => string)(input);
  } catch (error) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_IDEMPOTENCY_KEY_INVALID",
      `operation ${JSON.stringify(operation.id)} idempotency key function threw`,
      { operationId: operation.id, cause: error },
    );
  }
  if (typeof key !== "string" || key.trim().length === 0) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_IDEMPOTENCY_KEY_INVALID",
      `operation ${JSON.stringify(operation.id)} idempotency key must be a non-empty string`,
      { operationId: operation.id },
    );
  }
  const store = await resolveProvider(
    app,
    operation,
    declaration.store.id,
    operationProviders,
    singletonProviders,
  );
  if (!isIdempotencyStore(store)) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_IDEMPOTENCY_STORE_INVALID",
      `provider ${JSON.stringify(declaration.store.id)} did not create an idempotency store`,
      { operationId: operation.id, providerId: declaration.store.id },
    );
  }
  return { store, key: `${operation.id}:${key}`, windowMs: declaration.windowMs };
}

/**
 * Claims the key before the handler runs. Inside a transaction the scope is
 * the active capability map, so a transaction-aware store records the claim
 * and result atomically with the business change.
 */
async function runWithIdempotency(
  operation: AnyOperation,
  idempotency: PreparedIdempotency | undefined,
  scope: object | undefined,
  requestId: string,
  run: () => Promise<OperationSuccessResult>,
): Promise<OperationSuccessResult | OperationFailureResult> {
  if (!idempotency) return run();
  const context = Object.freeze({ ...(scope ? { scope } : {}), now: new Date() });
  const claim = await storeCall(operation, () =>
    idempotency.store.claim(idempotency.key, idempotency.windowMs, context),
  );
  if (claim === "duplicate") {
    const stored = await storeCall(operation, () =>
      idempotency.store.readResult(idempotency.key, context),
    );
    const replay = isStoredIdempotentResult(stored)
      ? stored
      : legacyEmptyIdempotentResult(operation, stored);
    if (!replay) {
      throw new OperationExecutionError(
        "SHIP_OPERATION_IDEMPOTENCY_RESULT_MISSING",
        `operation ${JSON.stringify(operation.id)} has a completed idempotency key without a stored result`,
        { operationId: operation.id, providerId: operation.idempotency?.store.id },
      );
    }
    return Object.freeze({
      ok: true as const,
      status: replay.status,
      data: replay.dataUndefined ? undefined : replay.data,
      requestId,
      ...(replay.headers ? { headers: replay.headers } : {}),
      replayed: true as const,
    });
  }
  if (claim === "in-flight") {
    return Object.freeze({
      ok: false as const,
      status: 409 as const,
      error: Object.freeze({
        code: "IDEMPOTENT_IN_FLIGHT" as const,
        message: "An identical request is still in flight",
        details: Object.freeze({ idempotencyKey: idempotency.key }),
      }),
      requestId,
    });
  }
  let result: OperationSuccessResult;
  try {
    result = await run();
  } catch (error) {
    try {
      await idempotency.store.release(idempotency.key, context);
    } catch {
      // The original failure is the meaningful one; a failed release expires with the window.
    }
    throw error;
  }
  await storeCall(operation, () =>
    idempotency.store.complete(
      idempotency.key,
      {
        status: result.status,
        data: result.data === undefined ? null : result.data,
        ...(result.data === undefined ? { dataUndefined: true } : {}),
        ...(result.headers ? { headers: result.headers } : {}),
      },
      context,
    ),
  );
  return result;
}

/** Recover empty responses written before undefined bodies had a JSON-safe marker. */
function legacyEmptyIdempotentResult(
  operation: AnyOperation,
  value: unknown,
): StoredIdempotentResult | undefined {
  if (
    operation.transport?.metadata?.response !== "empty" ||
    typeof value !== "object" ||
    value === null ||
    "data" in value
  ) {
    return undefined;
  }
  const normalized = { ...value, data: null, dataUndefined: true as const };
  return isStoredIdempotentResult(normalized) &&
    Reflect.get(operation.output, normalized.status) !== undefined
    ? normalized
    : undefined;
}

/**
 * A store that throws is an infrastructure outage, not a handler defect.
 * Callers such as webhook ingress map this code to a retry-inducing response
 * instead of accepting work the store could not record.
 */
async function storeCall<TResult>(
  operation: AnyOperation,
  call: () => Promise<TResult>,
): Promise<TResult> {
  try {
    return await call();
  } catch (error) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_IDEMPOTENCY_STORE_UNAVAILABLE",
      `idempotency store ${JSON.stringify(operation.idempotency?.store.id)} failed while running operation ${JSON.stringify(operation.id)}`,
      { operationId: operation.id, providerId: operation.idempotency?.store.id, cause: error },
    );
  }
}

function normalizeIssue(issue: SchemaIssue, prefix?: string): ValidationIssue {
  const path = (issue.path ?? []).map((segment) => {
    const key = typeof segment === "object" && segment !== null ? segment.key : segment;
    return typeof key === "number" ? key : String(key);
  });
  const code = Reflect.get(issue, "code");
  return Object.freeze({
    path: Object.freeze(prefix ? [prefix, ...path] : path),
    message: issue.message,
    ...(typeof code === "string" ? { code } : {}),
  });
}

/**
 * Why a failed transaction attempt may be re-run: a declared error code the
 * handler raised, or a transient driver failure the unit of work classified
 * anywhere in the cause chain (a handler-thrown 40001 arrives wrapped in
 * SHIP_OPERATION_HANDLER_FAILED). Everything else is final.
 */
function retryReason(
  error: unknown,
  on: ReadonlyArray<string>,
  controller: UnitOfWork<unknown>,
): string | undefined {
  if (error instanceof OperationFailure) return on.includes(error.code) ? error.code : undefined;
  if (error instanceof OperationExecutionError && error.code === "SHIP_OPERATION_ABORTED") {
    return undefined;
  }
  const kind = controller.classifyFailure?.(error);
  return kind !== undefined && on.includes(kind) ? kind : undefined;
}

const TRANSACTION_RETRY_BASE_DELAY_MS = 20;
const TRANSACTION_RETRY_MAX_DELAY_MS = 500;

/** Full jitter over an exponential window: 0-20 ms, 0-40 ms, 0-80 ms, ... capped at 500 ms. */
function transactionRetryDelay(attempt: number, signal: AbortSignal | undefined): Promise<void> {
  const window = Math.min(
    TRANSACTION_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
    TRANSACTION_RETRY_MAX_DELAY_MS,
  );
  const delay = Math.floor(Math.random() * window);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delay);
    function onAbort(): void {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function appExtensions(
  app: CompiledApplication<string, readonly AnyModule[]>,
): readonly AnyKernelExtension[] {
  return app.extensions ?? [];
}

function extensionStateFor<TOtherState = unknown>(
  app: CompiledApplication<string, readonly AnyModule[]>,
  extensionId: string,
): TOtherState | undefined {
  const state = app.extensionState;
  if (!state || !Object.hasOwn(state, extensionId)) return undefined;
  return state[extensionId] as TOtherState | undefined;
}

function throwIfAborted(operationId: string, signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new OperationExecutionError(
    "SHIP_OPERATION_ABORTED",
    `operation ${JSON.stringify(operationId)} was aborted`,
    { operationId, cause: signal.reason },
  );
}

import { createHash } from "node:crypto";
import type {
  AccessGraphNode,
  AnyModule,
  AnyOperation,
  CompiledApplication,
  OperationGraphNode,
} from "@sixthsummit/ship-core";
import type {
  ClientContract,
  ClientContractAttachment,
  ClientContractCache,
  ClientContractChannel,
  ClientContractMailer,
  ClientContractOperation,
  ClientContractRichText,
  ClientContractStreamResponse,
  ClientContractSuccess,
  JsonValue,
} from "./manifest.js";
import {
  ContractProjectionError,
  cloneJsonValue,
  projectContractSchema,
  stableJson,
} from "./schema.js";

export type {
  ClientContract,
  ClientContractAccess,
  ClientContractAttachment,
  ClientContractCache,
  ClientContractChannel,
  ClientContractChannelScope,
  ClientContractError,
  ClientContractMailer,
  ClientContractOperation,
  ClientContractRichText,
  ClientContractRichTextAttr,
  ClientContractRichTextExtension,
  ClientContractRichTextMark,
  ClientContractRichTextNode,
  ClientContractStreamLimits,
  ClientContractStreamResponse,
  ClientContractSuccess,
  ClientContractTransport,
} from "./manifest.js";

export interface ProjectContractOptions {
  /**
   * Inbound webhook operations are provider-facing, not browser-callable, so
   * the client manifest excludes them (ADR-0009). OpenAPI opts in so the
   * provider-facing endpoint is documented with `x-ship-webhook`.
   */
  readonly includeWebhooks?: boolean;
  /** Optional extension-specific projection options forwarded to `projectContract`. */
  readonly extensions?: Readonly<Record<string, unknown>>;
}

const LIFTED_APP_EXTENSIONS = new Set([
  "ship.realtime",
  "ship.storage",
  "ship.mail",
  "ship.rich-text",
]);
const LIFTED_OPERATION_EXTENSIONS = new Set([
  "ship.realtime",
  "ship.storage",
  "ship.rich-text",
  "ship.cache",
]);

function readRecordField(container: unknown, key: string): Record<string, unknown> | undefined {
  if (!isPlainRecord(container)) return undefined;
  const value = container[key];
  return isPlainRecord(value) ? value : undefined;
}

function readStringArrayField(container: unknown, key: string): readonly string[] | undefined {
  if (!isPlainRecord(container)) return undefined;
  const value = container[key];
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? (value as readonly string[])
    : undefined;
}

function omitKeys(
  record: Readonly<Record<string, JsonValue>> | undefined,
  keys: ReadonlySet<string>,
): Readonly<Record<string, JsonValue>> | undefined {
  if (!record) return undefined;
  const kept = Object.entries(record).filter(([key]) => !keys.has(key));
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

export function projectClientContract<
  const TApp extends CompiledApplication<string, readonly AnyModule[]>,
>(application: TApp, options: ProjectContractOptions = {}): ClientContract {
  const { appExtensions, operationExtensionsById, excludedOperations } =
    collectExtensionContractProjections(application, options);
  const operations = application.graph.operations
    .filter(
      (node) =>
        !excludedOperations.has(node.id) &&
        (options.includeWebhooks === true || !isWebhookTransport(node.transport)),
    )
    .map((node) => {
      const operation = Reflect.get(application.operationById, node.id) as AnyOperation;
      return projectOperation(operation, node, operationExtensionsById.get(node.id));
    });
  const channels =
    (readRecordField(appExtensions["ship.realtime"], "channels") as
      | Record<string, ClientContractChannel>
      | undefined) ?? {};
  const attachments =
    (readRecordField(appExtensions["ship.storage"], "attachments") as
      | Record<string, ClientContractAttachment>
      | undefined) ?? {};
  const mailers = readRecordField(appExtensions["ship.mail"], "mailers") as
    | Record<string, ClientContractMailer>
    | undefined;
  const richText = readRecordField(appExtensions["ship.rich-text"], "richText") as
    | Record<string, ClientContractRichText>
    | undefined;
  const remainingAppExtensions = omitKeys(appExtensions, LIFTED_APP_EXTENSIONS);
  // The contract carries no digest of itself: a stored hash changes whenever
  // any operation changes, so two branches editing different operations
  // always conflicted on that one line. `fingerprintClientContract` computes
  // it on demand for tooling that wants one.
  return deepFreeze(
    stableJson({
      schemaVersion: 1,
      appId: application.id,
      operations,
      channels,
      attachments,
      ...(mailers && Object.keys(mailers).length > 0 ? { mailers } : {}),
      ...(richText && Object.keys(richText).length > 0 ? { richText } : {}),
      ...(remainingAppExtensions ? { extensions: remainingAppExtensions } : {}),
    }),
  ) as unknown as ClientContract;
}

const EXTENSION_CONTRACT_PROJECTION_KEYS = new Set(["app", "operations", "excludeOperations"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function collectExtensionContractProjections(
  application: CompiledApplication<string, readonly AnyModule[]>,
  options: ProjectContractOptions,
): {
  readonly appExtensions: Record<string, JsonValue>;
  readonly operationExtensionsById: Map<string, Record<string, JsonValue>>;
  readonly excludedOperations: Set<string>;
} {
  const appExtensions: Record<string, JsonValue> = {};
  const operationExtensionsById = new Map<string, Record<string, JsonValue>>();
  const excludedOperations = new Set<string>();
  const extensions = [...(application.extensions ?? [])].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
  if (extensions.length === 0) {
    return { appExtensions, operationExtensionsById, excludedOperations };
  }

  const operationIds = new Set(application.graph.operations.map((node) => node.id));
  const extensionState = application.extensionState ?? {};
  const getExtensionState = <TOtherState = unknown>(extensionId: string): TOtherState | undefined =>
    (Object.hasOwn(extensionState, extensionId) ? extensionState[extensionId] : undefined) as
      | TOtherState
      | undefined;
  const frozenOptions = Object.freeze({ ...options });

  for (const extension of extensions) {
    if (!extension.projectContract) continue;
    let projection: unknown;
    try {
      projection = extension.projectContract({
        appId: application.id,
        modules: application.modules,
        graph: application.graph,
        state: getExtensionState(extension.id) as never,
        getExtensionState,
        projectSchema: (schema, context) =>
          projectContractSchema(schema, {
            extensionId: extension.id,
            ...(context.operationId ? { operationId: context.operationId } : {}),
            ...(context.channelId ? { channelId: context.channelId } : {}),
            path: context.path,
            ...(context.io ? { io: context.io } : {}),
          }),
        options: frozenOptions,
      });
    } catch (cause) {
      if (cause instanceof ContractProjectionError) throw cause;
      throw new ContractProjectionError(
        "SHIP_CONTRACT_EXTENSION_FAILED",
        `extension ${JSON.stringify(extension.id)} projectContract hook threw: ${cause instanceof Error ? cause.message : String(cause)}`,
        { extensionId: extension.id, path: "extensions", cause },
      );
    }
    if (projection === undefined) continue;

    const invalid: (message: string, path?: string) => never = (
      message,
      path = `extensions.${extension.id}.projectContract`,
    ) => {
      throw new ContractProjectionError(
        "SHIP_CONTRACT_EXTENSION_INVALID",
        `extension ${JSON.stringify(extension.id)} returned an invalid contract projection: ${message}`,
        { extensionId: extension.id, path },
      );
    };
    if (
      !isPlainRecord(projection) ||
      !Object.keys(projection).every((key) => EXTENSION_CONTRACT_PROJECTION_KEYS.has(key))
    ) {
      return invalid(
        "projection must be a plain object with only app, operations, or excludeOperations keys",
      );
    }
    const safeClone = (value: unknown, path: string): JsonValue => {
      try {
        return cloneJsonValue(value);
      } catch (error) {
        return invalid(error instanceof Error ? error.message : String(error), path);
      }
    };
    if (Object.hasOwn(projection, "app") && projection.app !== undefined) {
      appExtensions[extension.id] = safeClone(projection.app, `extensions.${extension.id}.app`);
    }
    if (Object.hasOwn(projection, "operations") && projection.operations !== undefined) {
      if (!isPlainRecord(projection.operations)) {
        invalid(
          "operations must be a plain object keyed by operation id",
          `extensions.${extension.id}.operations`,
        );
      }
      for (const [operationId, value] of Object.entries(projection.operations).sort(
        ([left], [right]) => left.localeCompare(right),
      )) {
        if (!operationIds.has(operationId)) {
          invalid(
            `unknown operation id ${JSON.stringify(operationId)}`,
            `extensions.${extension.id}.operations.${operationId}`,
          );
        }
        if (value === undefined) continue;
        const bucket = operationExtensionsById.get(operationId) ?? {};
        bucket[extension.id] = safeClone(
          value,
          `extensions.${extension.id}.operations.${operationId}`,
        );
        operationExtensionsById.set(operationId, bucket);
      }
    }
    if (
      Object.hasOwn(projection, "excludeOperations") &&
      projection.excludeOperations !== undefined
    ) {
      if (
        !Array.isArray(projection.excludeOperations) ||
        !projection.excludeOperations.every((item) => typeof item === "string")
      ) {
        invalid(
          "excludeOperations must be an array of operation ids",
          `extensions.${extension.id}.excludeOperations`,
        );
      }
      for (const operationId of projection.excludeOperations) {
        if (!operationIds.has(operationId)) {
          invalid(
            `unknown excluded operation id ${JSON.stringify(operationId)}`,
            `extensions.${extension.id}.excludeOperations`,
          );
        }
        excludedOperations.add(operationId);
      }
    }
  }

  return { appExtensions, operationExtensionsById, excludedOperations };
}

/**
 * The SHA-256 digest of a client contract's content, as `sha256:<hex>`.
 *
 * Hashes the stable (key-sorted) JSON of every field except a legacy
 * `fingerprint`, so a contract emitted by an older projector hashes to the
 * value it carried and a contract emitted today hashes to the same value it
 * would have carried. Deterministic for equal content; use it to label a
 * build, bust a cache or compare two emitted contracts without a byte diff.
 */
export function fingerprintClientContract(contract: ClientContract): `sha256:${string}` {
  const { fingerprint: _legacy, ...content } = contract;
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(stableJson(content)))
    .digest("hex")}`;
}

function projectOperation(
  operation: AnyOperation,
  node: OperationGraphNode,
  extensionProjections?: Readonly<Record<string, JsonValue>>,
): ClientContractOperation {
  const access: AccessGraphNode = node.access;
  const input = Object.fromEntries(
    Object.entries(operation.input)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, schema]) => [
        name,
        projectContractSchema(schema, {
          operationId: operation.id,
          path: `input.${name}`,
          io: "input",
        }),
      ]),
  );
  const success = Object.entries(operation.output)
    .map(([status, schema]) => {
      const numericStatus = Number(status);
      const responseMode = operation.transport?.metadata?.response;
      const projected =
        numericStatus === 204 || numericStatus === 205 || responseMode === "redirect"
          ? { vendor: schema["~standard"].vendor, jsonSchema: {} }
          : responseMode === "binary"
            ? {
                vendor: schema["~standard"].vendor,
                jsonSchema: { type: "string", format: "binary" },
              }
            : projectContractSchema(schema, {
                operationId: operation.id,
                path: `output.${status}`,
                io: "output",
              });
      return Object.freeze({ status: numericStatus, ...projected });
    })
    .sort((left, right) => left.status - right.status);
  const errors = operation.errors
    .map((error) =>
      Object.freeze({
        code: error.code,
        status: error.status,
        message: error.message,
        ...(error.headers ? { headers: [...error.headers] } : {}),
        ...(error.details
          ? {
              details: projectContractSchema(error.details, {
                operationId: operation.id,
                path: `errors.${error.code}.details`,
                io: "output",
              }),
            }
          : {}),
      }),
    )
    .sort((left, right) => left.code.localeCompare(right.code));

  const streamDeclaration = operation.transport?.response;
  const cacheExt = extensionProjections?.["ship.cache"];
  const cache = readRecordField(cacheExt, "cache") as ClientContractCache | undefined;
  const invalidates = readStringArrayField(cacheExt, "invalidates");
  const publishes =
    readStringArrayField(extensionProjections?.["ship.realtime"], "publishes") ?? [];
  const attachments = readStringArrayField(extensionProjections?.["ship.storage"], "attachments");
  const richText = readStringArrayField(extensionProjections?.["ship.rich-text"], "richText");
  const remainingOpExtensions = omitKeys(extensionProjections, LIFTED_OPERATION_EXTENSIONS);
  return deepFreeze({
    id: operation.id,
    input,
    success,
    errors,
    access,
    // `node.transaction` stays out: executor policy that no client acts on,
    // and copying it made server-only changes regenerate the client contract.
    ...(operation.idempotency ? { idempotency: { windowMs: operation.idempotency.windowMs } } : {}),
    ...(cache ? { cache } : {}),
    ...(invalidates ? { invalidates: [...invalidates] } : {}),
    publishes: [...publishes],
    ...(attachments ? { attachments: [...attachments] } : {}),
    ...(richText ? { richText: [...richText] } : {}),
    ...(operation.transport
      ? {
          transport: {
            kind: operation.transport.kind,
            ...(operation.transport.binding ? { binding: operation.transport.binding } : {}),
            ...(operation.transport.metadata ? { metadata: operation.transport.metadata } : {}),
          },
        }
      : {}),
    ...(streamDeclaration?.mode === "stream"
      ? { response: projectStreamResponse(operation, streamDeclaration, success) }
      : {}),
    ...(remainingOpExtensions ? { extensions: remainingOpExtensions } : {}),
  }) as unknown as ClientContractOperation;
}

function projectStreamResponse(
  operation: AnyOperation,
  declaration: NonNullable<AnyOperation["transport"]>["response"] & { readonly mode: "stream" },
  success: readonly ClientContractSuccess[],
): ClientContractStreamResponse {
  const { status: _status, ...terminal } = success.find(({ status }) => status === 200) ?? {
    status: 200,
    vendor: "ship",
    jsonSchema: {},
  };
  return {
    mode: "stream",
    framing: declaration.framing as "sse",
    frame: projectContractSchema(declaration.frame, {
      operationId: operation.id,
      path: "transport.response.frame",
      io: "output",
    }),
    terminal,
    limits: {
      heartbeatMs: declaration.heartbeatMs as number,
      maxDurationMs: declaration.maxDurationMs as number,
      maxFrames: declaration.maxFrames as number,
    },
  };
}

/** True when transport metadata carries the kernel's webhook facts. */
export function isWebhookTransport(
  transport: { readonly metadata?: unknown } | undefined,
): boolean {
  const metadata = transport?.metadata;
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    typeof Reflect.get(metadata, "webhook") === "object" &&
    Reflect.get(metadata, "webhook") !== null
  );
}

function deepFreeze<TValue>(value: TValue): TValue {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
}

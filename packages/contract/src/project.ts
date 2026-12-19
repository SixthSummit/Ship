import { createHash } from "node:crypto";
import type {
  AccessGraphNode,
  AnyChannel,
  AnyModule,
  AnyOperation,
  AttachmentGraphNode,
  CompiledApplication,
  OperationGraphNode,
  RichTextGraphNode,
} from "@sixthsummit/ship-core";
import type {
  ClientContract,
  ClientContractAttachment,
  ClientContractChannel,
  ClientContractMailer,
  ClientContractOperation,
  ClientContractRichText,
  ClientContractRichTextAttr,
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
  const channels = Object.fromEntries(
    application.modules
      .flatMap((module) => module.channels)
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((channel) => [channel.id, projectChannel(channel)]),
  );
  const attachments = Object.fromEntries(
    application.graph.attachments.map((node) => [node.id, projectAttachment(node)]),
  );
  const mailers: Record<string, ClientContractMailer> = Object.fromEntries(
    application.graph.mailers.map((mailer) => [
      mailer.id,
      Object.freeze({ messages: Object.freeze([...mailer.messages]) }),
    ]),
  );
  const richText: Record<string, ClientContractRichText> = Object.fromEntries(
    (application.graph.richText ?? []).map((node) => [node.id, projectRichText(node)]),
  );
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
      ...(Object.keys(mailers).length > 0 ? { mailers } : {}),
      ...(Object.keys(richText).length > 0 ? { richText } : {}),
      ...(Object.keys(appExtensions).length > 0 ? { extensions: appExtensions } : {}),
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
  return deepFreeze({
    id: operation.id,
    input,
    success,
    errors,
    access,
    // `node.transaction` stays out: executor policy that no client acts on,
    // and copying it made server-only changes regenerate the client contract.
    ...(operation.idempotency ? { idempotency: { windowMs: operation.idempotency.windowMs } } : {}),
    ...(node.cache
      ? {
          cache: {
            ttlMs: node.cache.ttlMs,
            scope: node.cache.scope,
            tags: [...node.cache.tags],
            cacheControl: node.cache.cacheControl,
          },
        }
      : {}),
    ...(node.invalidates ? { invalidates: [...node.invalidates] } : {}),
    publishes: operation.publishes.map((channel) => channel.id).sort(),
    ...(node.attachments ? { attachments: [...node.attachments] } : {}),
    ...(node.richText ? { richText: [...node.richText] } : {}),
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
    ...(extensionProjections ? { extensions: extensionProjections } : {}),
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

function projectChannel(channel: AnyChannel): ClientContractChannel {
  return deepFreeze({
    scope: channel.scope,
    payload: projectContractSchema(channel.payload, {
      channelId: channel.id,
      path: "payload",
      io: "output",
    }),
    presence: channel.presence,
  });
}

/** The upload policy only: never the provider, the key layout or the ledger binding. */
function projectAttachment(node: AttachmentGraphNode): ClientContractAttachment {
  return deepFreeze({
    cardinality: node.cardinality,
    contentTypes: [...node.contentTypes],
    maxBytes: node.maxBytes,
    visibility: node.visibility,
    maxCount: node.maxCount,
    variants: [...node.variants],
  });
}

/** The structural specs only: what the editor needs to agree with the server, never a renderer or validator. */
function projectRichText(node: RichTextGraphNode): ClientContractRichText {
  return deepFreeze({
    schemaVersion: node.schemaVersion,
    ...(node.attachmentId ? { attachment: node.attachmentId } : {}),
    maxBytes: node.maxBytes,
    maxDepth: node.maxDepth,
    extensions: node.extensions.map((extension) => ({
      name: extension.name,
      nodes: Object.fromEntries(
        Object.entries(extension.nodes).map(([name, spec]) => [
          name,
          {
            group: spec.group,
            ...(spec.content !== undefined ? { content: spec.content } : {}),
            ...(spec.atom !== undefined ? { atom: spec.atom } : {}),
            ...(spec.marks !== undefined ? { marks: spec.marks } : {}),
            ...(spec.attrs !== undefined ? { attrs: projectAttrs(spec.attrs) } : {}),
          },
        ]),
      ),
      marks: Object.fromEntries(
        Object.entries(extension.marks).map(([name, spec]) => [
          name,
          { ...(spec.attrs !== undefined ? { attrs: projectAttrs(spec.attrs) } : {}) },
        ]),
      ),
    })),
  });
}

function projectAttrs(
  attrs: Readonly<Record<string, ClientContractRichTextAttr>>,
): Readonly<Record<string, ClientContractRichTextAttr>> {
  return Object.fromEntries(
    Object.entries(attrs).map(([name, spec]) => [
      name,
      {
        type: spec.type,
        ...(spec.required !== undefined ? { required: spec.required } : {}),
        ...(spec.nullable !== undefined ? { nullable: spec.nullable } : {}),
        ...(spec.default !== undefined ? { default: spec.default } : {}),
        ...(spec.enum !== undefined ? { enum: [...spec.enum] } : {}),
        ...(spec.maxLength !== undefined ? { maxLength: spec.maxLength } : {}),
      },
    ]),
  );
}

function deepFreeze<TValue>(value: TValue): TValue {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
}

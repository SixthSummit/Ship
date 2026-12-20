import type { InferSchemaInput, InferSchemaOutput, RuntimeSchema } from "@sixthsummit/ship-core";
import { isRuntimeSchema } from "@sixthsummit/ship-core";
import { z } from "zod";
import type { JsonObject, JsonSchema, JsonValue, ProjectedContractSchema } from "./manifest.js";

const CONTRACT_METADATA_KEY = "~ship.contract";
const CODEC_ID_PATTERN = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u;

export type {
  JsonObject,
  JsonPrimitive,
  JsonSchema,
  JsonValue,
  ProjectedContractSchema,
} from "./manifest.js";

export type ContractProjectionDiagnosticCode =
  | "SHIP_CONTRACT_SCHEMA_UNSUPPORTED"
  | "SHIP_CONTRACT_SCHEMA_INVALID"
  | "SHIP_CONTRACT_CODEC_INVALID"
  | "SHIP_CONTRACT_HTTP_REQUIRED"
  | "SHIP_CONTRACT_INPUT_LOCATION_UNSUPPORTED"
  | "SHIP_CONTRACT_GET_BODY_UNSUPPORTED"
  | "SHIP_CONTRACT_PATH_PARAMETER_MISMATCH"
  | "SHIP_CONTRACT_PARAMETER_SCHEMA_INVALID"
  | "SHIP_CONTRACT_EXTENSION_INVALID"
  | "SHIP_CONTRACT_EXTENSION_FAILED";

export class ContractProjectionError extends Error {
  readonly code: ContractProjectionDiagnosticCode;
  readonly operationId?: string;
  readonly channelId?: string;
  readonly extensionId?: string;
  readonly path?: string;

  constructor(
    code: ContractProjectionDiagnosticCode,
    message: string,
    options: {
      readonly operationId?: string;
      readonly channelId?: string;
      readonly extensionId?: string;
      readonly path?: string;
      readonly cause?: unknown;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "ContractProjectionError";
    this.code = code;
    this.operationId = options.operationId;
    this.channelId = options.channelId;
    this.extensionId = options.extensionId;
    this.path = options.path;
  }
}

/** Identifies the declaration a schema projection belongs to. */
export type ContractSchemaContext = (
  | {
      readonly operationId: string;
      readonly channelId?: undefined;
      readonly extensionId?: undefined;
    }
  | {
      readonly channelId: string;
      readonly operationId?: undefined;
      readonly extensionId?: undefined;
    }
  | {
      readonly extensionId: string;
      readonly operationId?: string;
      readonly channelId?: string;
    }
) & {
  readonly path: string;
  /** Selects the wire-facing side of schemas that normalize input values. */
  readonly io?: "input" | "output";
};

export interface ContractSchemaMetadata {
  readonly jsonSchema: JsonSchema;
  /** Named browser-safe codec supplied to createHttpOperationClient(). */
  readonly codec?: string;
}

export interface ContractSchema<TInput = unknown, TOutput = TInput>
  extends RuntimeSchema<TInput, TOutput> {
  readonly "~ship.contract": ContractSchemaMetadata;
}

export interface ContractSchemaOptions {
  readonly jsonSchema: JsonSchema;
  readonly codec?: string;
}

/**
 * Escape hatch that attaches a client-safe JSON Schema projection to a
 * Standard Schema.
 *
 * Plain Zod 4 schemas project natively via `z.toJSONSchema()` and should not be
 * wrapped here. For individual transformed or `Date` fields inside a Zod
 * object, prefer `isoDateTimeString()`, `isoDateTimeCodec()`,
 * `isoDateString()`, or `wireSchema()` so you do not duplicate the parent
 * object's JSON Schema. Reserve `contractSchema()` for non-Zod Standard Schema
 * vendors or top-level binary, opaque, or named-codec values (for example
 * `Uint8Array`, `FormData`, or `codec: "date.iso"`).
 *
 * The runtime validator remains authoritative; this metadata is consumed only
 * by contract/OpenAPI projection and the generated HTTP client.
 */
export function contractSchema<TSchema extends RuntimeSchema>(
  schema: TSchema,
  options: ContractSchemaOptions,
): ContractSchema<InferSchemaInput<TSchema>, InferSchemaOutput<TSchema>> {
  if (!isRuntimeSchema(schema) || typeof options !== "object" || options === null) {
    throw new ContractProjectionError(
      "SHIP_CONTRACT_SCHEMA_INVALID",
      "contractSchema requires a Standard Schema v1 validator and JSON Schema options",
    );
  }
  if (options.codec !== undefined && !CODEC_ID_PATTERN.test(options.codec)) {
    throw new ContractProjectionError(
      "SHIP_CONTRACT_CODEC_INVALID",
      `contract codec id must be lowercase dot/dash notation; received ${JSON.stringify(options.codec)}`,
    );
  }
  let jsonSchema: JsonSchema;
  try {
    jsonSchema = cloneJsonSchema(options.jsonSchema);
  } catch (cause) {
    throw new ContractProjectionError(
      "SHIP_CONTRACT_SCHEMA_INVALID",
      `contract JSON Schema must contain only finite JSON-safe values: ${safeErrorMessage(cause)}`,
      { cause },
    );
  }
  return Object.freeze({
    "~standard": schema["~standard"],
    [CONTRACT_METADATA_KEY]: Object.freeze({
      jsonSchema,
      ...(options.codec ? { codec: options.codec } : {}),
    }),
  }) as ContractSchema<InferSchemaInput<TSchema>, InferSchemaOutput<TSchema>>;
}

interface MutableZodInternals {
  readonly def: unknown;
  processJSONSchema?: (ctx: unknown, json: Record<string, unknown>, params: unknown) => void;
}

interface CloneableZodSchema {
  readonly _zod: MutableZodInternals;
  clone?: (newDef?: unknown, params?: { readonly parent: boolean }) => CloneableZodSchema;
}

/**
 * Attaches a JSON Schema projection to a Zod 4 schema while keeping it a real,
 * composable `z.ZodType`.
 *
 * Use this for an individual transformed or `Date` field inside `z.object(...)`
 * so one field never forces wrapping the parent object in `contractSchema()`.
 * The returned schema is cloned detached from the caller's instance, so
 * annotating it never mutates or aliases sibling references to `schema`.
 */
export function wireSchema<TSchema extends z.ZodType>(
  schema: TSchema,
  jsonSchema: JsonSchema,
): TSchema {
  if (
    !isRuntimeSchema(schema) ||
    schema["~standard"].vendor !== "zod" ||
    typeof (schema as unknown as { readonly _zod?: { readonly def?: unknown } })._zod?.def !==
      "object"
  ) {
    throw new ContractProjectionError(
      "SHIP_CONTRACT_SCHEMA_INVALID",
      "wireSchema requires a Zod 4 schema and a JSON Schema object",
    );
  }
  let normalized: JsonSchema;
  try {
    normalized = cloneJsonSchema(jsonSchema);
  } catch (cause) {
    throw new ContractProjectionError(
      "SHIP_CONTRACT_SCHEMA_INVALID",
      `contract JSON Schema must contain only finite JSON-safe values: ${safeErrorMessage(cause)}`,
      { cause },
    );
  }
  const detached = z.core.clone(schema, schema._zod.def, { parent: false });
  const existingMeta = z.globalRegistry.get(schema);
  if (existingMeta !== undefined) {
    z.globalRegistry.add(detached, { ...existingMeta });
  }
  return attachWireJsonSchema(detached, normalized);
}

/**
 * Composable Zod 4 ISO-8601 date-time string field.
 *
 * Accepts ISO-8601 date-time strings (UTC `Z` or explicit `±HH:MM` offset) or
 * valid `Date` instances and normalizes them to canonical UTC ISO-8601 strings.
 * Projects to `{ type: "string", format: "date-time" }` for both `input` and
 * `output`, including inside `z.object(...)`, `.optional()`, `.nullable()`, and
 * `z.array(...)`.
 */
export function isoDateTimeString() {
  return wireSchema(
    z
      .union([z.iso.datetime({ offset: true }), z.date()])
      .transform((value) =>
        value instanceof Date ? value.toISOString() : new Date(value).toISOString(),
      ),
    { type: "string", format: "date-time" },
  );
}

/**
 * Composable Zod 4 ISO-8601 date-time wire codec (`string` ↔ `Date`).
 *
 * Intended for operation **input** schemas: decodes wire ISO-8601 date-time
 * strings (UTC `Z` or explicit `±HH:MM` offset) into `Date` instances and
 * projects to `{ type: "string", format: "date-time" }`. Pair with
 * `isoDateTimeString()` on operation **output** schemas because Standard Schema
 * output validation executes `validate()` (decode), not Zod `encode()`.
 * Direct `encode()` / `decode()` calls remain available on the returned codec.
 */
export function isoDateTimeCodec() {
  return wireSchema(
    z.codec(z.iso.datetime({ offset: true }), z.date(), {
      decode: (value) => new Date(value),
      encode: (value) => value.toISOString(),
    }),
    { type: "string", format: "date-time" },
  );
}

/**
 * Composable Zod 4 ISO-8601 calendar date field (`YYYY-MM-DD`).
 *
 * Validates real calendar dates (including leap years) and projects to
 * `{ type: "string", format: "date" }` for both `input` and `output`.
 */
export function isoDateString() {
  return wireSchema(z.iso.date(), { type: "string", format: "date" });
}

function attachWireJsonSchema<TSchema>(target: TSchema, jsonSchema: JsonSchema): TSchema {
  const internal = target as unknown as CloneableZodSchema;
  internal._zod.processJSONSchema = (_ctx, json) => {
    Object.assign(json, cloneMutableJson(jsonSchema) as Record<string, unknown>);
  };
  const originalClone = internal.clone;
  if (typeof originalClone === "function") {
    internal.clone = function cloneWithWireJsonSchema(newDef, params) {
      const next = originalClone.call(this, newDef, params);
      if (next && typeof next === "object" && "_zod" in next) {
        attachWireJsonSchema(next, jsonSchema);
      }
      return next;
    };
  }
  return target;
}

function cloneMutableJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map((item) => cloneMutableJson(item));
  if (isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, cloneMutableJson(item)]),
    );
  }
  return value;
}

export function projectContractSchema(
  schema: RuntimeSchema,
  context: ContractSchemaContext,
): ProjectedContractSchema {
  const metadata = Reflect.get(schema, CONTRACT_METADATA_KEY);
  if (metadata !== undefined) {
    if (
      typeof metadata !== "object" ||
      metadata === null ||
      !("jsonSchema" in metadata) ||
      (Reflect.get(metadata, "codec") !== undefined &&
        (typeof Reflect.get(metadata, "codec") !== "string" ||
          !CODEC_ID_PATTERN.test(Reflect.get(metadata, "codec"))))
    ) {
      throw projectionError(
        "SHIP_CONTRACT_SCHEMA_INVALID",
        "contract schema metadata is invalid",
        context,
      );
    }
    try {
      return Object.freeze({
        vendor: schema["~standard"].vendor,
        jsonSchema: cloneJsonSchema(Reflect.get(metadata, "jsonSchema")),
        ...(Reflect.get(metadata, "codec")
          ? { codec: Reflect.get(metadata, "codec") as string }
          : {}),
      });
    } catch (cause) {
      if (cause instanceof ContractProjectionError) throw cause;
      throw projectionError(
        "SHIP_CONTRACT_SCHEMA_INVALID",
        "contract JSON Schema must contain only finite JSON-safe values",
        context,
        cause,
      );
    }
  }

  if (schema["~standard"].vendor !== "zod") {
    throw projectionError(
      "SHIP_CONTRACT_SCHEMA_UNSUPPORTED",
      `schema vendor ${JSON.stringify(schema["~standard"].vendor)} has no contract projection`,
      context,
    );
  }

  try {
    const projected = z.toJSONSchema(schema as z.ZodType, { io: context.io ?? "output" });
    const { $schema: _dialect, ...jsonSchema } = projected;
    return Object.freeze({
      vendor: "zod",
      jsonSchema: cloneJsonSchema(jsonSchema as JsonSchema),
    });
  } catch (cause) {
    throw projectionError(
      "SHIP_CONTRACT_SCHEMA_UNSUPPORTED",
      `Zod schema cannot be represented safely in the client contract: ${safeErrorMessage(cause)}`,
      context,
      cause,
    );
  }
}

export function stableJson<TValue>(value: TValue): TValue {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => stableJson(item))) as TValue;
  }
  if (isJsonObject(value)) {
    return Object.freeze(
      Object.fromEntries(
        Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, item]) => [key, stableJson(item)]),
      ),
    ) as TValue;
  }
  return value;
}

export function cloneJsonValue(value: unknown): JsonValue {
  return cloneJson(value, new WeakSet());
}

function cloneJsonSchema(value: unknown): JsonSchema {
  const cloned = cloneJson(value, new WeakSet());
  if (!isJsonObject(cloned)) throw new TypeError("JSON Schema root must be an object");
  return stableJson(cloned);
}

function cloneJson(value: unknown, ancestors: WeakSet<object>): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("JSON numbers must be finite");
    return value;
  }
  if (typeof value !== "object") throw new TypeError("value is not JSON-safe");
  if (ancestors.has(value)) throw new TypeError("JSON value contains a cycle");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return Object.freeze(value.map((item) => cloneJson(item, ancestors)));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("JSON objects must be plain objects");
    }
    return Object.freeze(
      Object.fromEntries(
        Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, item]) => [key, cloneJson(item, ancestors)]),
      ),
    );
  } finally {
    ancestors.delete(value);
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function projectionError(
  code: ContractProjectionDiagnosticCode,
  message: string,
  context: ContractSchemaContext,
  cause?: unknown,
): ContractProjectionError {
  return new ContractProjectionError(code, message, {
    ...(context.operationId ? { operationId: context.operationId } : {}),
    ...(context.channelId ? { channelId: context.channelId } : {}),
    ...(context.extensionId ? { extensionId: context.extensionId } : {}),
    path: context.path,
    cause,
  });
}

function safeErrorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

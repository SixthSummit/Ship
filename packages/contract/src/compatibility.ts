/**
 * Pure, browser-safe contract compatibility checker for staggered deployments.
 *
 * Compares a baseline `ClientContract` (older deployed client) against a
 * candidate `ClientContract` (newer API server) and classifies every difference
 * as either `breaking` or `additive`. Zero Node, Zod, or server imports.
 */

import type {
  ClientContract,
  ClientContractAccess,
  ClientContractAttachment,
  ClientContractChannel,
  ClientContractError,
  ClientContractOperation,
  ClientContractStreamResponse,
  JsonObject,
  JsonSchema,
  JsonValue,
  ProjectedContractSchema,
} from "./manifest.js";

export type ContractCompatibilityChangeSeverity = "breaking" | "additive";

export type ContractCompatibilityCode =
  | "SHIP_COMPAT_SCHEMA_VERSION_CHANGED"
  | "SHIP_COMPAT_APP_ID_CHANGED"
  | "SHIP_COMPAT_OPERATION_ADDED"
  | "SHIP_COMPAT_OPERATION_REMOVED"
  | "SHIP_COMPAT_TRANSPORT_CHANGED"
  | "SHIP_COMPAT_TRANSPORT_WIDENED"
  | "SHIP_COMPAT_ACCESS_TIGHTENED"
  | "SHIP_COMPAT_ACCESS_RELAXED"
  | "SHIP_COMPAT_INPUT_LOCATION_ADDED_REQUIRED"
  | "SHIP_COMPAT_INPUT_LOCATION_ADDED_OPTIONAL"
  | "SHIP_COMPAT_INPUT_LOCATION_REMOVED"
  | "SHIP_COMPAT_INPUT_REQUIRED_FIELD_ADDED"
  | "SHIP_COMPAT_INPUT_OPTIONAL_FIELD_ADDED"
  | "SHIP_COMPAT_INPUT_FIELD_REMOVED"
  | "SHIP_COMPAT_INPUT_FIELD_BECAME_REQUIRED"
  | "SHIP_COMPAT_INPUT_FIELD_BECAME_OPTIONAL"
  | "SHIP_COMPAT_INPUT_SCHEMA_INCOMPATIBLE"
  | "SHIP_COMPAT_INPUT_SCHEMA_WIDENED"
  | "SHIP_COMPAT_SUCCESS_STATUS_ADDED"
  | "SHIP_COMPAT_SUCCESS_STATUS_REMOVED"
  | "SHIP_COMPAT_OUTPUT_FIELD_REMOVED"
  | "SHIP_COMPAT_OUTPUT_FIELD_ADDED"
  | "SHIP_COMPAT_OUTPUT_FIELD_BECAME_OPTIONAL"
  | "SHIP_COMPAT_OUTPUT_FIELD_BECAME_REQUIRED"
  | "SHIP_COMPAT_OUTPUT_SCHEMA_INCOMPATIBLE"
  | "SHIP_COMPAT_OUTPUT_SCHEMA_NARROWED"
  | "SHIP_COMPAT_ERROR_ADDED"
  | "SHIP_COMPAT_ERROR_REMOVED"
  | "SHIP_COMPAT_ERROR_STATUS_CHANGED"
  | "SHIP_COMPAT_ERROR_HEADER_REMOVED"
  | "SHIP_COMPAT_ERROR_HEADER_ADDED"
  | "SHIP_COMPAT_ERROR_DETAILS_REMOVED"
  | "SHIP_COMPAT_ERROR_DETAILS_ADDED"
  | "SHIP_COMPAT_STREAM_CHANGED"
  | "SHIP_COMPAT_CHANNEL_ADDED"
  | "SHIP_COMPAT_CHANNEL_REMOVED"
  | "SHIP_COMPAT_CHANNEL_CHANGED"
  | "SHIP_COMPAT_CHANNEL_WIDENED"
  | "SHIP_COMPAT_ATTACHMENT_ADDED"
  | "SHIP_COMPAT_ATTACHMENT_REMOVED"
  | "SHIP_COMPAT_ATTACHMENT_CHANGED"
  | "SHIP_COMPAT_ATTACHMENT_WIDENED";

export interface ContractCompatibilityChange {
  readonly code: ContractCompatibilityCode;
  readonly severity: ContractCompatibilityChangeSeverity;
  readonly message: string;
  readonly hint: string;
  readonly operationId?: string;
  readonly channelId?: string;
  readonly attachmentId?: string;
  readonly path: string;
}

export interface ContractCompatibilityReport {
  readonly compatible: boolean;
  readonly baselineAppId: string;
  readonly candidateAppId: string;
  readonly breaking: readonly ContractCompatibilityChange[];
  readonly additive: readonly ContractCompatibilityChange[];
  readonly summary: Readonly<{
    readonly breaking: number;
    readonly additive: number;
    readonly operationsChecked: number;
    readonly operationsAdded: number;
    readonly operationsRemoved: number;
  }>;
}

type SchemaDirection = "input" | "output";

interface SubjectContext {
  readonly operationId?: string;
  readonly channelId?: string;
  readonly attachmentId?: string;
}

interface ChangeCollector {
  readonly breaking: ContractCompatibilityChange[];
  readonly additive: ContractCompatibilityChange[];
  record(
    code: ContractCompatibilityCode,
    severity: ContractCompatibilityChangeSeverity,
    path: string,
    message: string,
    hint: string,
    subject?: SubjectContext,
  ): void;
}

interface CodeOverride {
  readonly breaking: ContractCompatibilityCode;
  readonly additive: ContractCompatibilityCode;
}

const NON_STRUCTURAL_KEYWORDS = new Set([
  "$schema",
  "$comment",
  "description",
  "title",
  "default",
  "examples",
]);

const STRING_KEYWORDS = new Set(["minLength", "maxLength", "pattern", "format"]);
const NUMBER_KEYWORDS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
]);
const ARRAY_KEYWORDS = new Set(["items", "prefixItems", "minItems", "maxItems", "uniqueItems"]);
const OBJECT_KEYWORDS = new Set([
  "properties",
  "required",
  "additionalProperties",
  "propertyNames",
]);
const REQUEST_BODY_LIMIT_KEYS = [
  "maxBytes",
  "maxFiles",
  "maxFileBytes",
  "maxFields",
  "maxFieldBytes",
] as const;
const STREAM_LIMIT_KEYS = ["maxDurationMs", "maxFrames"] as const;

const INPUT_CODES: CodeOverride = {
  breaking: "SHIP_COMPAT_INPUT_SCHEMA_INCOMPATIBLE",
  additive: "SHIP_COMPAT_INPUT_SCHEMA_WIDENED",
};

const OUTPUT_CODES: CodeOverride = {
  breaking: "SHIP_COMPAT_OUTPUT_SCHEMA_INCOMPATIBLE",
  additive: "SHIP_COMPAT_OUTPUT_SCHEMA_NARROWED",
};

const CHANNEL_CODES: CodeOverride = {
  breaking: "SHIP_COMPAT_CHANNEL_CHANGED",
  additive: "SHIP_COMPAT_CHANNEL_WIDENED",
};

/**
 * Checks whether older clients compiled against `baseline` can safely call a
 * server exposing `candidate`.
 *
 * Legacy `fingerprint` and operation `transaction` fields are ignored so
 * manifests emitted before `@sixthsummit/ship-contract` 1.6 compare cleanly.
 */
export function checkContractCompatibility(
  baseline: ClientContract,
  candidate: ClientContract,
): ContractCompatibilityReport {
  assertContractShape(baseline, "baseline");
  assertContractShape(candidate, "candidate");

  const collector = createCollector();

  if (baseline.schemaVersion !== candidate.schemaVersion) {
    collector.record(
      "SHIP_COMPAT_SCHEMA_VERSION_CHANGED",
      "breaking",
      "schemaVersion",
      `contract schemaVersion changed from ${baseline.schemaVersion} to ${candidate.schemaVersion}`,
      "Deploy clients supporting the new manifest schemaVersion before removing support for schemaVersion 1.",
    );
  }

  if (baseline.appId !== candidate.appId) {
    collector.record(
      "SHIP_COMPAT_APP_ID_CHANGED",
      "breaking",
      "appId",
      `contract appId changed from ${JSON.stringify(baseline.appId)} to ${JSON.stringify(candidate.appId)}`,
      "Keep appId stable across staggered deployments.",
    );
  }

  const baselineOps = new Map(baseline.operations.map((op) => [op.id, op]));
  const candidateOps = new Map(candidate.operations.map((op) => [op.id, op]));

  let operationsChecked = 0;
  let operationsAdded = 0;
  let operationsRemoved = 0;

  for (const [operationId, baseOp] of baselineOps) {
    const nextOp = candidateOps.get(operationId);
    if (!nextOp) {
      operationsRemoved += 1;
      collector.record(
        "SHIP_COMPAT_OPERATION_REMOVED",
        "breaking",
        `operations.${operationId}`,
        `operation ${JSON.stringify(operationId)} was removed`,
        "Keep the operation deployed until all older clients stop calling it, or introduce a new operation id.",
        { operationId },
      );
      continue;
    }
    operationsChecked += 1;
    compareOperations(baseOp, nextOp, collector);
  }

  for (const operationId of candidateOps.keys()) {
    if (!baselineOps.has(operationId)) {
      operationsAdded += 1;
      collector.record(
        "SHIP_COMPAT_OPERATION_ADDED",
        "additive",
        `operations.${operationId}`,
        `operation ${JSON.stringify(operationId)} was added`,
        "Existing clients ignore newly added operations.",
        { operationId },
      );
    }
  }

  compareChannels(baseline.channels ?? {}, candidate.channels ?? {}, collector);
  compareAttachments(baseline.attachments ?? {}, candidate.attachments ?? {}, collector);

  const breaking = Object.freeze(sortChanges(collector.breaking));
  const additive = Object.freeze(sortChanges(collector.additive));

  return Object.freeze({
    compatible: breaking.length === 0,
    baselineAppId: baseline.appId,
    candidateAppId: candidate.appId,
    breaking,
    additive,
    summary: Object.freeze({
      breaking: breaking.length,
      additive: additive.length,
      operationsChecked,
      operationsAdded,
      operationsRemoved,
    }),
  });
}

function assertContractShape(contract: unknown, label: string): asserts contract is ClientContract {
  if (
    !isPlainObject(contract) ||
    !Number.isInteger(contract.schemaVersion) ||
    typeof contract.appId !== "string" ||
    contract.appId.length === 0 ||
    !Array.isArray(contract.operations)
  ) {
    throw new TypeError(
      `${label} must be a ClientContract object with schemaVersion, appId, and operations`,
    );
  }
}

function createCollector(): ChangeCollector {
  const breaking: ContractCompatibilityChange[] = [];
  const additive: ContractCompatibilityChange[] = [];
  return {
    breaking,
    additive,
    record(code, severity, path, message, hint, subject = {}) {
      const entry: ContractCompatibilityChange = Object.freeze({
        code,
        severity,
        message,
        hint,
        path,
        ...(subject.operationId !== undefined ? { operationId: subject.operationId } : {}),
        ...(subject.channelId !== undefined ? { channelId: subject.channelId } : {}),
        ...(subject.attachmentId !== undefined ? { attachmentId: subject.attachmentId } : {}),
      });
      if (severity === "breaking") breaking.push(entry);
      else additive.push(entry);
    },
  };
}

function sortChanges(changes: ContractCompatibilityChange[]): ContractCompatibilityChange[] {
  return [...changes].sort((left, right) => {
    const leftId = left.operationId ?? left.channelId ?? left.attachmentId ?? "";
    const rightId = right.operationId ?? right.channelId ?? right.attachmentId ?? "";
    return (
      leftId.localeCompare(rightId) ||
      left.path.localeCompare(right.path) ||
      left.code.localeCompare(right.code) ||
      left.message.localeCompare(right.message)
    );
  });
}

function compareOperations(
  baseline: ClientContractOperation,
  candidate: ClientContractOperation,
  collector: ChangeCollector,
): void {
  const subject: SubjectContext = { operationId: baseline.id };
  compareTransport(baseline, candidate, collector, subject);
  compareAccess(baseline.access, candidate.access, collector, subject);
  compareInputs(baseline.input, candidate.input, collector, subject);
  compareSuccesses(baseline, candidate, collector, subject);
  compareErrors(baseline.errors, candidate.errors, collector, subject);
  compareStreams(baseline.response, candidate.response, collector, subject);
}

function compareTransport(
  baseline: ClientContractOperation,
  candidate: ClientContractOperation,
  collector: ChangeCollector,
  subject: SubjectContext,
): void {
  const baseTransport = baseline.transport;
  const nextTransport = candidate.transport;
  if (!baseTransport && !nextTransport) return;
  if (!baseTransport || !nextTransport) {
    collector.record(
      "SHIP_COMPAT_TRANSPORT_CHANGED",
      "breaking",
      "transport",
      `operation ${JSON.stringify(baseline.id)} transport changed from ${baseTransport?.kind ?? "none"} to ${nextTransport?.kind ?? "none"}`,
      "Keep the existing transport binding active until older clients migrate.",
      subject,
    );
    return;
  }
  if (baseTransport.kind !== nextTransport.kind) {
    collector.record(
      "SHIP_COMPAT_TRANSPORT_CHANGED",
      "breaking",
      "transport.kind",
      `operation ${JSON.stringify(baseline.id)} transport kind changed from ${JSON.stringify(baseTransport.kind)} to ${JSON.stringify(nextTransport.kind)}`,
      "Create a new operation id when changing transport kind.",
      subject,
    );
    return;
  }
  if (baseTransport.kind !== "http") return;

  const baseMeta = baseTransport.metadata ?? {};
  const nextMeta = nextTransport.metadata ?? {};

  if (baseMeta.method !== nextMeta.method) {
    collector.record(
      "SHIP_COMPAT_TRANSPORT_CHANGED",
      "breaking",
      "transport.metadata.method",
      `HTTP method changed from ${String(baseMeta.method)} to ${String(nextMeta.method)}`,
      "Add a new operation for the new HTTP method instead of mutating the existing binding.",
      subject,
    );
  }
  if (baseMeta.path !== nextMeta.path) {
    collector.record(
      "SHIP_COMPAT_TRANSPORT_CHANGED",
      "breaking",
      "transport.metadata.path",
      `HTTP path changed from ${String(baseMeta.path)} to ${String(nextMeta.path)}`,
      "Keep the old path route mounted until older clients stop requesting it.",
      subject,
    );
  }
  if (baseMeta.response !== nextMeta.response) {
    collector.record(
      "SHIP_COMPAT_TRANSPORT_CHANGED",
      "breaking",
      "transport.metadata.response",
      `HTTP response mode changed from ${String(baseMeta.response)} to ${String(nextMeta.response)}`,
      "Do not change response representation mode in place; introduce a new operation id.",
      subject,
    );
  }

  const baseQueryParsing =
    typeof baseMeta.queryParsing === "string" ? baseMeta.queryParsing : "strict";
  const nextQueryParsing =
    typeof nextMeta.queryParsing === "string" ? nextMeta.queryParsing : "strict";
  if (baseQueryParsing !== nextQueryParsing) {
    collector.record(
      "SHIP_COMPAT_TRANSPORT_CHANGED",
      "breaking",
      "transport.metadata.queryParsing",
      `queryParsing changed from ${JSON.stringify(baseQueryParsing)} to ${JSON.stringify(nextQueryParsing)}`,
      "Preserve query parsing semantics for existing operations.",
      subject,
    );
  }

  const baseAllowedTypes = readResponseMediaTypes(baseMeta);
  const nextAllowedTypes = readResponseMediaTypes(nextMeta);
  if (baseAllowedTypes.size > 0 || nextAllowedTypes.size > 0) {
    for (const mediaType of nextAllowedTypes) {
      if (!baseAllowedTypes.has(mediaType)) {
        collector.record(
          "SHIP_COMPAT_TRANSPORT_CHANGED",
          "breaking",
          "transport.metadata.contentType",
          `response content type ${JSON.stringify(mediaType)} is not accepted by baseline clients`,
          "Keep returning only response media types declared in the baseline contract.",
          subject,
        );
      }
    }
    if (baseAllowedTypes.size > 0 && nextAllowedTypes.size === 0) {
      collector.record(
        "SHIP_COMPAT_TRANSPORT_CHANGED",
        "breaking",
        "transport.metadata.contentType",
        "response content type declaration was removed from candidate contract",
        "Keep declaring response media types accepted by baseline clients.",
        subject,
      );
    } else {
      for (const mediaType of baseAllowedTypes) {
        if (!nextAllowedTypes.has(mediaType) && nextAllowedTypes.size > 0) {
          collector.record(
            "SHIP_COMPAT_TRANSPORT_WIDENED",
            "additive",
            "transport.metadata.contentType",
            `response content type ${JSON.stringify(mediaType)} is no longer emitted (subset remains valid)`,
            "Baseline clients accept the remaining declared response media types.",
            subject,
          );
        }
      }
    }
  }

  compareRequestBodyPolicy(baseMeta.requestBody, nextMeta.requestBody, collector, subject);
}

function readResponseMediaTypes(metadata: JsonObject): Set<string> {
  const result = new Set<string>();
  if (Array.isArray(metadata.contentTypes)) {
    for (const item of metadata.contentTypes) {
      if (typeof item === "string") {
        const normalized = normalizeMediaType(item);
        if (normalized) result.add(normalized);
      }
    }
  } else if (typeof metadata.contentType === "string") {
    const normalized = normalizeMediaType(metadata.contentType);
    if (normalized) result.add(normalized);
  }
  return result;
}

function normalizeMediaType(value: string): string {
  return value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function compareRequestBodyPolicy(
  baseRaw: JsonValue | undefined,
  nextRaw: JsonValue | undefined,
  collector: ChangeCollector,
  subject: SubjectContext,
): void {
  const basePolicy = isPlainObject(baseRaw) ? baseRaw : { mode: "json" };
  const nextPolicy = isPlainObject(nextRaw) ? nextRaw : { mode: "json" };
  const baseMode = typeof basePolicy.mode === "string" ? basePolicy.mode : "json";
  const nextMode = typeof nextPolicy.mode === "string" ? nextPolicy.mode : "json";

  if (baseMode !== nextMode) {
    collector.record(
      "SHIP_COMPAT_TRANSPORT_CHANGED",
      "breaking",
      "transport.metadata.requestBody.mode",
      `request body mode changed from ${JSON.stringify(baseMode)} to ${JSON.stringify(nextMode)}`,
      "Introduce a new operation id instead of changing request body encoding.",
      subject,
    );
    return;
  }

  for (const key of REQUEST_BODY_LIMIT_KEYS) {
    const baseLimit = typeof basePolicy[key] === "number" ? basePolicy[key] : undefined;
    const nextLimit = typeof nextPolicy[key] === "number" ? nextPolicy[key] : undefined;
    if (baseLimit === nextLimit) continue;
    if (baseLimit === undefined && nextLimit !== undefined) {
      collector.record(
        "SHIP_COMPAT_TRANSPORT_CHANGED",
        "breaking",
        `transport.metadata.requestBody.${key}`,
        `request body ${key} limit ${nextLimit} was added`,
        "Avoid introducing stricter request size limits without a deprecation period.",
        subject,
      );
    } else if (baseLimit !== undefined && nextLimit === undefined) {
      collector.record(
        "SHIP_COMPAT_TRANSPORT_WIDENED",
        "additive",
        `transport.metadata.requestBody.${key}`,
        `request body ${key} limit ${baseLimit} was removed`,
        "Removing request limits accepts all baseline requests.",
        subject,
      );
    } else if (baseLimit !== undefined && nextLimit !== undefined && nextLimit < baseLimit) {
      collector.record(
        "SHIP_COMPAT_TRANSPORT_CHANGED",
        "breaking",
        `transport.metadata.requestBody.${key}`,
        `request body ${key} decreased from ${baseLimit} to ${nextLimit}`,
        "Increase or preserve request body limits so baseline payloads remain accepted.",
        subject,
      );
    } else if (baseLimit !== undefined && nextLimit !== undefined && nextLimit > baseLimit) {
      collector.record(
        "SHIP_COMPAT_TRANSPORT_WIDENED",
        "additive",
        `transport.metadata.requestBody.${key}`,
        `request body ${key} increased from ${baseLimit} to ${nextLimit}`,
        "Increasing request limits is backward-compatible.",
        subject,
      );
    }
  }

  if (baseMode === "raw") {
    const baseTypes = new Set(
      Array.isArray(basePolicy.contentTypes)
        ? basePolicy.contentTypes.filter((item): item is string => typeof item === "string")
        : [],
    );
    const nextTypes = new Set(
      Array.isArray(nextPolicy.contentTypes)
        ? nextPolicy.contentTypes.filter((item): item is string => typeof item === "string")
        : [],
    );
    for (const type of baseTypes) {
      if (!nextTypes.has(type)) {
        collector.record(
          "SHIP_COMPAT_TRANSPORT_CHANGED",
          "breaking",
          "transport.metadata.requestBody.contentTypes",
          `raw request content type ${JSON.stringify(type)} was removed`,
          "Keep accepting previously declared raw content types.",
          subject,
        );
      }
    }
    for (const type of nextTypes) {
      if (!baseTypes.has(type)) {
        collector.record(
          "SHIP_COMPAT_TRANSPORT_WIDENED",
          "additive",
          "transport.metadata.requestBody.contentTypes",
          `raw request content type ${JSON.stringify(type)} was added`,
          "Accepting extra raw content types is backward-compatible.",
          subject,
        );
      }
    }
  }

  if (baseMode === "json") {
    const behaviorDefaults: readonly [string, "reject" | "ignore"][] = [
      ["onNonJsonContentType", "reject"],
      ["onInvalidJson", "reject"],
      ["onEmptyJsonBody", "ignore"],
    ];
    for (const [key, fallback] of behaviorDefaults) {
      const baseValue =
        basePolicy[key] === "reject" || basePolicy[key] === "ignore" ? basePolicy[key] : fallback;
      const nextValue =
        nextPolicy[key] === "reject" || nextPolicy[key] === "ignore" ? nextPolicy[key] : fallback;
      if (baseValue === nextValue) continue;
      if (baseValue === "ignore" && nextValue === "reject") {
        collector.record(
          "SHIP_COMPAT_TRANSPORT_CHANGED",
          "breaking",
          `transport.metadata.requestBody.${key}`,
          `JSON request policy ${key} tightened from "ignore" to "reject"`,
          "Keep ignoring inputs that baseline clients may send until clients are updated.",
          subject,
        );
      } else {
        collector.record(
          "SHIP_COMPAT_TRANSPORT_WIDENED",
          "additive",
          `transport.metadata.requestBody.${key}`,
          `JSON request policy ${key} relaxed from "reject" to "ignore"`,
          "Relaxing JSON body rejection accepts all baseline requests.",
          subject,
        );
      }
    }
  }
}

function compareAccess(
  baseline: ClientContractAccess,
  candidate: ClientContractAccess,
  collector: ChangeCollector,
  subject: SubjectContext,
): void {
  const relation = classifyAccessRelation(baseline, candidate);
  if (relation === "same") return;
  if (relation === "relaxed") {
    collector.record(
      "SHIP_COMPAT_ACCESS_RELAXED",
      "additive",
      "access",
      `access relaxed from ${formatAccess(baseline)} to ${formatAccess(candidate)}`,
      "Relaxed access accepts every baseline caller.",
      subject,
    );
    return;
  }
  collector.record(
    "SHIP_COMPAT_ACCESS_TIGHTENED",
    "breaking",
    "access",
    `access tightened from ${formatAccess(baseline)} to ${formatAccess(candidate)}`,
    "Verify older callers supply the required credentials and permissions before tightening access.",
    subject,
  );
}

function classifyAccessRelation(
  baseline: ClientContractAccess,
  candidate: ClientContractAccess,
): "same" | "relaxed" | "tightened" {
  if (baseline.kind === candidate.kind) {
    if (baseline.kind === "provider" && candidate.kind === "provider") {
      return baseline.provider === candidate.provider ? "same" : "tightened";
    }
    if (baseline.kind === "permissions" && candidate.kind === "permissions") {
      const baseSet = new Set(baseline.permissions);
      const nextSet = new Set(candidate.permissions);
      if (baseline.mode === candidate.mode && setsEqual(baseSet, nextSet)) return "same";
      if (baseSet.size === 1 && setsEqual(baseSet, nextSet)) return "same";
      if (baseline.mode === "all" && candidate.mode === "all") {
        return isSubset(nextSet, baseSet) ? "relaxed" : "tightened";
      }
      if (baseline.mode === "any" && candidate.mode === "any") {
        return isSubset(baseSet, nextSet) ? "relaxed" : "tightened";
      }
      if (baseline.mode === "all" && candidate.mode === "any") {
        for (const perm of baseSet) {
          if (nextSet.has(perm)) return "relaxed";
        }
        return "tightened";
      }
      return "tightened";
    }
    return "same";
  }

  const rank = (kind: ClientContractAccess["kind"]): number => {
    if (kind === "public") return 0;
    if (kind === "optional-identity") return 1;
    if (kind === "authenticated") return 2;
    return 3;
  };
  const baseRank = rank(baseline.kind);
  const nextRank = rank(candidate.kind);
  if (baseRank === nextRank) return "tightened";
  return nextRank < baseRank ? "relaxed" : "tightened";
}

function formatAccess(access: ClientContractAccess): string {
  if (access.kind === "permissions") {
    return `permissions(${access.mode}: ${[...access.permissions].sort().join(", ")})`;
  }
  if (access.kind === "provider") return `provider(${access.provider})`;
  return access.kind;
}

function compareInputs(
  baseline: Readonly<Record<string, ProjectedContractSchema>>,
  candidate: Readonly<Record<string, ProjectedContractSchema>>,
  collector: ChangeCollector,
  subject: SubjectContext,
): void {
  const baseKeys = Object.keys(baseline).sort();
  const nextKeys = Object.keys(candidate).sort();

  for (const location of baseKeys) {
    if (!Object.hasOwn(candidate, location)) {
      collector.record(
        "SHIP_COMPAT_INPUT_LOCATION_REMOVED",
        "breaking",
        `input.${location}`,
        `input location ${JSON.stringify(location)} was removed`,
        "Baseline clients always send declared input locations and will fail validation.",
        subject,
      );
      continue;
    }
    const baseSchema = baseline[location] as ProjectedContractSchema;
    const nextSchema = candidate[location] as ProjectedContractSchema;
    compareProjectedSchemas(
      baseSchema,
      nextSchema,
      `input.${location}`,
      "input",
      collector,
      subject,
    );
  }

  for (const location of nextKeys) {
    if (Object.hasOwn(baseline, location)) continue;
    const nextSchema = candidate[location] as ProjectedContractSchema;
    const acceptsAbsent = isOptionalAddedInputLocation(location, nextSchema.jsonSchema);
    if (acceptsAbsent) {
      collector.record(
        "SHIP_COMPAT_INPUT_LOCATION_ADDED_OPTIONAL",
        "additive",
        `input.${location}`,
        `optional input location ${JSON.stringify(location)} was added`,
        "Baseline clients that omit this location continue to pass validation.",
        subject,
      );
    } else {
      collector.record(
        "SHIP_COMPAT_INPUT_LOCATION_ADDED_REQUIRED",
        "breaking",
        `input.${location}`,
        `required input location ${JSON.stringify(location)} was added`,
        "Make the new location optional with no required fields, or introduce a new operation id.",
        subject,
      );
    }
  }
}

function isOptionalAddedInputLocation(location: string, jsonSchema: JsonSchema): boolean {
  if (location === "params") return false;
  const cleaned = stripAnnotations(jsonSchema);
  if (isWildcardSchema(cleaned)) return true;
  if (location === "body") return false;
  if (location !== "query" && location !== "headers") return false;
  if (cleaned.type !== "object") return false;
  const required = readRequired(cleaned);
  return required.size === 0;
}

function compareSuccesses(
  baseline: ClientContractOperation,
  candidate: ClientContractOperation,
  collector: ChangeCollector,
  subject: SubjectContext,
): void {
  const baseByStatus = new Map(baseline.success.map((item) => [item.status, item]));
  const nextByStatus = new Map(candidate.success.map((item) => [item.status, item]));

  let sharedStatuses = 0;
  for (const status of baseByStatus.keys()) {
    if (nextByStatus.has(status)) sharedStatuses += 1;
  }

  for (const [status, baseSuccess] of baseByStatus) {
    const nextSuccess = nextByStatus.get(status);
    if (!nextSuccess) {
      collector.record(
        "SHIP_COMPAT_SUCCESS_STATUS_REMOVED",
        sharedStatuses === 0 ? "breaking" : "additive",
        `success.${status}`,
        `success status ${status} was removed`,
        sharedStatuses === 0
          ? "Keep at least one baseline success status code or introduce a new operation id."
          : "Other shared baseline success statuses remain available.",
        subject,
      );
      continue;
    }
    if (status === 204 || status === 205) continue;
    if (baseline.transport?.metadata?.response === "redirect") continue;
    compareProjectedSchemas(
      baseSuccess,
      nextSuccess,
      `output.${status}`,
      "output",
      collector,
      subject,
    );
  }

  for (const status of nextByStatus.keys()) {
    if (!baseByStatus.has(status)) {
      collector.record(
        "SHIP_COMPAT_SUCCESS_STATUS_ADDED",
        "breaking",
        `success.${status}`,
        `new success status ${status} was added`,
        "Baseline HTTP clients reject undeclared success status codes with SHIP_CLIENT_RESPONSE_INVALID.",
        subject,
      );
    }
  }
}

function compareErrors(
  baseline: readonly ClientContractError[],
  candidate: readonly ClientContractError[],
  collector: ChangeCollector,
  subject: SubjectContext,
): void {
  const baseByCode = new Map((baseline ?? []).map((error) => [error.code, error]));
  const nextByCode = new Map((candidate ?? []).map((error) => [error.code, error]));

  for (const [code, baseError] of baseByCode) {
    const nextError = nextByCode.get(code);
    if (!nextError) {
      collector.record(
        "SHIP_COMPAT_ERROR_REMOVED",
        "additive",
        `errors.${code}`,
        `error ${JSON.stringify(code)} was removed`,
        "Baseline clients continue to accept responses without this error.",
        subject,
      );
      continue;
    }
    if (baseError.status !== nextError.status) {
      collector.record(
        "SHIP_COMPAT_ERROR_STATUS_CHANGED",
        "breaking",
        `errors.${code}.status`,
        `error ${JSON.stringify(code)} status changed from ${baseError.status} to ${nextError.status}`,
        "Keep error status codes stable or declare a new error code.",
        subject,
      );
    }

    const baseHeaders = new Map(
      (baseError.headers ?? []).map((name) => [name.toLowerCase(), name]),
    );
    const nextHeaders = new Map(
      (nextError.headers ?? []).map((name) => [name.toLowerCase(), name]),
    );
    for (const [lower, original] of baseHeaders) {
      if (!nextHeaders.has(lower)) {
        collector.record(
          "SHIP_COMPAT_ERROR_HEADER_REMOVED",
          "breaking",
          `errors.${code}.headers`,
          `declared error header ${JSON.stringify(original)} was removed from ${JSON.stringify(code)}`,
          "Baseline HTTP clients reject failures missing declared headers with SHIP_CLIENT_RESPONSE_INVALID.",
          subject,
        );
      }
    }
    for (const [lower, original] of nextHeaders) {
      if (!baseHeaders.has(lower)) {
        collector.record(
          "SHIP_COMPAT_ERROR_HEADER_ADDED",
          "additive",
          `errors.${code}.headers`,
          `error header ${JSON.stringify(original)} was added to ${JSON.stringify(code)}`,
          "Baseline clients retain extra response headers safely.",
          subject,
        );
      }
    }

    if (baseError.details && !nextError.details) {
      collector.record(
        "SHIP_COMPAT_ERROR_DETAILS_REMOVED",
        "breaking",
        `errors.${code}.details`,
        `error details schema was removed from ${JSON.stringify(code)}`,
        "Keep returning declared error details until older clients migrate.",
        subject,
      );
    } else if (!baseError.details && nextError.details) {
      collector.record(
        "SHIP_COMPAT_ERROR_DETAILS_ADDED",
        "additive",
        `errors.${code}.details`,
        `error details schema was added to ${JSON.stringify(code)}`,
        "Baseline clients ignore or preserve extra error details.",
        subject,
      );
    } else if (baseError.details && nextError.details) {
      compareProjectedSchemas(
        baseError.details,
        nextError.details,
        `errors.${code}.details`,
        "output",
        collector,
        subject,
      );
    }
  }

  for (const [code, nextError] of nextByCode) {
    if (!baseByCode.has(code)) {
      collector.record(
        "SHIP_COMPAT_ERROR_ADDED",
        "breaking",
        `errors.${code}`,
        `new error ${JSON.stringify(code)} (status ${nextError.status}) was added`,
        "Baseline HTTP clients reject undeclared error codes with SHIP_CLIENT_RESPONSE_INVALID.",
        subject,
      );
    }
  }
}

function compareStreams(
  baseline: ClientContractStreamResponse | undefined,
  candidate: ClientContractStreamResponse | undefined,
  collector: ChangeCollector,
  subject: SubjectContext,
): void {
  if (!baseline && !candidate) return;
  if (!baseline || !candidate) {
    collector.record(
      "SHIP_COMPAT_STREAM_CHANGED",
      "breaking",
      "response",
      `operation switched between ${baseline ? "stream" : "unary"} and ${candidate ? "stream" : "unary"} response mode`,
      "Introduce a new operation id instead of changing unary vs. stream mode.",
      subject,
    );
    return;
  }
  if (baseline.mode !== candidate.mode || baseline.framing !== candidate.framing) {
    collector.record(
      "SHIP_COMPAT_STREAM_CHANGED",
      "breaking",
      "response.framing",
      `stream framing changed from ${baseline.framing} to ${candidate.framing}`,
      "Preserve stream framing across staggered deployments.",
      subject,
    );
  }
  if (candidate.limits.heartbeatMs > baseline.limits.heartbeatMs) {
    collector.record(
      "SHIP_COMPAT_STREAM_CHANGED",
      "breaking",
      "response.limits.heartbeatMs",
      `stream heartbeatMs increased from ${baseline.limits.heartbeatMs} to ${candidate.limits.heartbeatMs}`,
      "Increasing heartbeat intervals can trip idle timeouts on baseline clients.",
      subject,
    );
  } else if (candidate.limits.heartbeatMs < baseline.limits.heartbeatMs) {
    collector.record(
      "SHIP_COMPAT_TRANSPORT_WIDENED",
      "additive",
      "response.limits.heartbeatMs",
      `stream heartbeatMs decreased from ${baseline.limits.heartbeatMs} to ${candidate.limits.heartbeatMs}`,
      "More frequent heartbeats are compatible with baseline clients.",
      subject,
    );
  }
  for (const key of STREAM_LIMIT_KEYS) {
    const baseValue = baseline.limits[key];
    const nextValue = candidate.limits[key];
    if (nextValue < baseValue) {
      collector.record(
        "SHIP_COMPAT_STREAM_CHANGED",
        "breaking",
        `response.limits.${key}`,
        `stream ${key} decreased from ${baseValue} to ${nextValue}`,
        "Keep stream limits at or above baseline values.",
        subject,
      );
    } else if (nextValue > baseValue) {
      collector.record(
        "SHIP_COMPAT_TRANSPORT_WIDENED",
        "additive",
        `response.limits.${key}`,
        `stream ${key} increased from ${baseValue} to ${nextValue}`,
        "Higher stream limits are backward-compatible.",
        subject,
      );
    }
  }
  compareProjectedSchemas(
    baseline.frame,
    candidate.frame,
    "response.frame",
    "output",
    collector,
    subject,
    {
      breaking: "SHIP_COMPAT_STREAM_CHANGED",
      additive: "SHIP_COMPAT_OUTPUT_SCHEMA_NARROWED",
    },
  );
  if (baseline.terminal && !candidate.terminal) {
    collector.record(
      "SHIP_COMPAT_STREAM_CHANGED",
      "breaking",
      "response.terminal",
      "stream terminal payload schema was removed",
      "Keep emitting the stream terminal value expected by baseline clients.",
      subject,
    );
  } else if (!baseline.terminal && candidate.terminal) {
    collector.record(
      "SHIP_COMPAT_OUTPUT_SCHEMA_NARROWED",
      "additive",
      "response.terminal",
      "stream terminal payload schema was added",
      "Baseline clients fall back to the status 200 schema or ignore extra fields.",
      subject,
    );
  } else if (baseline.terminal && candidate.terminal) {
    compareProjectedSchemas(
      baseline.terminal,
      candidate.terminal,
      "response.terminal",
      "output",
      collector,
      subject,
      {
        breaking: "SHIP_COMPAT_STREAM_CHANGED",
        additive: "SHIP_COMPAT_OUTPUT_SCHEMA_NARROWED",
      },
    );
  }
}

function compareChannels(
  baseline: Readonly<Record<string, ClientContractChannel>>,
  candidate: Readonly<Record<string, ClientContractChannel>>,
  collector: ChangeCollector,
): void {
  for (const [channelId, baseChannel] of Object.entries(baseline)) {
    const nextChannel = candidate[channelId];
    const subject: SubjectContext = { channelId };
    if (!nextChannel) {
      collector.record(
        "SHIP_COMPAT_CHANNEL_REMOVED",
        "breaking",
        `channels.${channelId}`,
        `channel ${JSON.stringify(channelId)} was removed`,
        "Keep realtime channels active until older clients unsubscribe.",
        subject,
      );
      continue;
    }
    if (baseChannel.scope !== nextChannel.scope) {
      collector.record(
        "SHIP_COMPAT_CHANNEL_CHANGED",
        "breaking",
        `channels.${channelId}.scope`,
        `channel ${JSON.stringify(channelId)} scope changed from ${baseChannel.scope} to ${nextChannel.scope}`,
        "Introduce a new channel id when changing scope.",
        subject,
      );
    }
    if (baseChannel.presence && !nextChannel.presence) {
      collector.record(
        "SHIP_COMPAT_CHANNEL_CHANGED",
        "breaking",
        `channels.${channelId}.presence`,
        `channel ${JSON.stringify(channelId)} disabled presence`,
        "Keep presence enabled until older clients stop reading it.",
        subject,
      );
    } else if (!baseChannel.presence && nextChannel.presence) {
      collector.record(
        "SHIP_COMPAT_CHANNEL_WIDENED",
        "additive",
        `channels.${channelId}.presence`,
        `channel ${JSON.stringify(channelId)} enabled presence`,
        "Enabling presence is backward-compatible.",
        subject,
      );
    }
    compareProjectedSchemas(
      baseChannel.payload,
      nextChannel.payload,
      `channels.${channelId}.payload`,
      "output",
      collector,
      subject,
      CHANNEL_CODES,
    );
  }

  for (const channelId of Object.keys(candidate)) {
    if (!Object.hasOwn(baseline, channelId)) {
      collector.record(
        "SHIP_COMPAT_CHANNEL_ADDED",
        "additive",
        `channels.${channelId}`,
        `channel ${JSON.stringify(channelId)} was added`,
        "Existing clients ignore newly added channels.",
        { channelId },
      );
    }
  }
}

function compareAttachments(
  baseline: Readonly<Record<string, ClientContractAttachment>>,
  candidate: Readonly<Record<string, ClientContractAttachment>>,
  collector: ChangeCollector,
): void {
  for (const [attachmentId, baseAttachment] of Object.entries(baseline)) {
    const nextAttachment = candidate[attachmentId];
    const subject: SubjectContext = { attachmentId };
    if (!nextAttachment) {
      collector.record(
        "SHIP_COMPAT_ATTACHMENT_REMOVED",
        "breaking",
        `attachments.${attachmentId}`,
        `attachment ${JSON.stringify(attachmentId)} was removed`,
        "Keep declared attachments until older clients stop uploading to them.",
        subject,
      );
      continue;
    }
    if (baseAttachment.cardinality !== nextAttachment.cardinality) {
      collector.record(
        "SHIP_COMPAT_ATTACHMENT_CHANGED",
        "breaking",
        `attachments.${attachmentId}.cardinality`,
        `attachment ${JSON.stringify(attachmentId)} cardinality changed from ${baseAttachment.cardinality} to ${nextAttachment.cardinality}`,
        "Introduce a new attachment id instead of changing cardinality.",
        subject,
      );
    }
    if (baseAttachment.visibility !== nextAttachment.visibility) {
      collector.record(
        "SHIP_COMPAT_ATTACHMENT_CHANGED",
        "breaking",
        `attachments.${attachmentId}.visibility`,
        `attachment ${JSON.stringify(attachmentId)} visibility changed from ${baseAttachment.visibility} to ${nextAttachment.visibility}`,
        "Changing visibility alters access semantics for existing clients.",
        subject,
      );
    }
    if (nextAttachment.maxBytes < baseAttachment.maxBytes) {
      collector.record(
        "SHIP_COMPAT_ATTACHMENT_CHANGED",
        "breaking",
        `attachments.${attachmentId}.maxBytes`,
        `attachment ${JSON.stringify(attachmentId)} maxBytes decreased from ${baseAttachment.maxBytes} to ${nextAttachment.maxBytes}`,
        "Keep maxBytes at or above the baseline limit.",
        subject,
      );
    } else if (nextAttachment.maxBytes > baseAttachment.maxBytes) {
      collector.record(
        "SHIP_COMPAT_ATTACHMENT_WIDENED",
        "additive",
        `attachments.${attachmentId}.maxBytes`,
        `attachment ${JSON.stringify(attachmentId)} maxBytes increased from ${baseAttachment.maxBytes} to ${nextAttachment.maxBytes}`,
        "Higher upload limits are backward-compatible.",
        subject,
      );
    }
    if (nextAttachment.maxCount < baseAttachment.maxCount) {
      collector.record(
        "SHIP_COMPAT_ATTACHMENT_CHANGED",
        "breaking",
        `attachments.${attachmentId}.maxCount`,
        `attachment ${JSON.stringify(attachmentId)} maxCount decreased from ${baseAttachment.maxCount} to ${nextAttachment.maxCount}`,
        "Keep maxCount at or above the baseline limit.",
        subject,
      );
    } else if (nextAttachment.maxCount > baseAttachment.maxCount) {
      collector.record(
        "SHIP_COMPAT_ATTACHMENT_WIDENED",
        "additive",
        `attachments.${attachmentId}.maxCount`,
        `attachment ${JSON.stringify(attachmentId)} maxCount increased from ${baseAttachment.maxCount} to ${nextAttachment.maxCount}`,
        "Higher maxCount limits are backward-compatible.",
        subject,
      );
    }

    const baseTypes = new Set(baseAttachment.contentTypes.map(normalizeMediaType));
    const nextTypes = new Set(nextAttachment.contentTypes.map(normalizeMediaType));
    for (const type of baseTypes) {
      if (!nextTypes.has(type)) {
        collector.record(
          "SHIP_COMPAT_ATTACHMENT_CHANGED",
          "breaking",
          `attachments.${attachmentId}.contentTypes`,
          `attachment ${JSON.stringify(attachmentId)} removed content type ${JSON.stringify(type)}`,
          "Keep accepting content types permitted in the baseline contract.",
          subject,
        );
      }
    }
    for (const type of nextTypes) {
      if (!baseTypes.has(type)) {
        collector.record(
          "SHIP_COMPAT_ATTACHMENT_WIDENED",
          "additive",
          `attachments.${attachmentId}.contentTypes`,
          `attachment ${JSON.stringify(attachmentId)} added content type ${JSON.stringify(type)}`,
          "Accepting extra content types is backward-compatible.",
          subject,
        );
      }
    }

    const baseVariants = new Set(baseAttachment.variants);
    const nextVariants = new Set(nextAttachment.variants);
    for (const variant of baseVariants) {
      if (!nextVariants.has(variant)) {
        collector.record(
          "SHIP_COMPAT_ATTACHMENT_CHANGED",
          "breaking",
          `attachments.${attachmentId}.variants`,
          `attachment ${JSON.stringify(attachmentId)} removed variant ${JSON.stringify(variant)}`,
          "Keep declared variants until older clients stop requesting them.",
          subject,
        );
      }
    }
    for (const variant of nextVariants) {
      if (!baseVariants.has(variant)) {
        collector.record(
          "SHIP_COMPAT_ATTACHMENT_WIDENED",
          "additive",
          `attachments.${attachmentId}.variants`,
          `attachment ${JSON.stringify(attachmentId)} added variant ${JSON.stringify(variant)}`,
          "Additional variants are backward-compatible.",
          subject,
        );
      }
    }
  }

  for (const attachmentId of Object.keys(candidate)) {
    if (!Object.hasOwn(baseline, attachmentId)) {
      collector.record(
        "SHIP_COMPAT_ATTACHMENT_ADDED",
        "additive",
        `attachments.${attachmentId}`,
        `attachment ${JSON.stringify(attachmentId)} was added`,
        "Existing clients ignore newly added attachments.",
        { attachmentId },
      );
    }
  }
}

function compareProjectedSchemas(
  baseline: ProjectedContractSchema,
  candidate: ProjectedContractSchema,
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  override?: CodeOverride,
): void {
  const codes = override ?? (direction === "input" ? INPUT_CODES : OUTPUT_CODES);
  if (baseline.codec !== candidate.codec) {
    collector.record(
      codes.breaking,
      "breaking",
      path,
      `codec changed from ${JSON.stringify(baseline.codec ?? null)} to ${JSON.stringify(candidate.codec ?? null)}`,
      "Keep wire codecs aligned between baseline clients and candidate servers.",
      subject,
    );
    return;
  }
  compareJsonSchemas(
    baseline.jsonSchema,
    candidate.jsonSchema,
    path,
    direction,
    collector,
    subject,
    override,
  );
}

function compareJsonSchemas(
  rawBaseline: JsonSchema,
  rawCandidate: JsonSchema,
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  override?: CodeOverride,
): void {
  const codes = override ?? (direction === "input" ? INPUT_CODES : OUTPUT_CODES);
  const baseline = stripAnnotations(rawBaseline);
  const candidate = stripAnnotations(rawCandidate);

  if (canonicalJson(baseline) === canonicalJson(candidate)) return;

  const baseWildcard = isWildcardSchema(baseline);
  const nextWildcard = isWildcardSchema(candidate);
  if (baseWildcard || nextWildcard) {
    if (direction === "input") {
      if (nextWildcard) {
        collector.record(
          codes.additive,
          "additive",
          path,
          "input schema widened to accept any value",
          "Baseline inputs remain valid.",
          subject,
        );
      } else {
        collector.record(
          codes.breaking,
          "breaking",
          path,
          "input schema narrowed from unconstrained value to a concrete schema",
          "Keep input schemas as permissive as the baseline contract.",
          subject,
        );
      }
    } else if (baseWildcard) {
      collector.record(
        codes.additive,
        "additive",
        path,
        "output schema narrowed from unconstrained value to a concrete schema",
        "Baseline clients accept the narrower concrete output.",
        subject,
      );
    } else {
      collector.record(
        codes.breaking,
        "breaking",
        path,
        "output schema widened to an unconstrained value",
        "Preserve concrete output schemas expected by baseline clients.",
        subject,
      );
    }
    return;
  }

  const discriminatedResult = tryCompareDiscriminatedUnions(
    baseline,
    candidate,
    path,
    direction,
    collector,
    subject,
    override,
  );
  if (discriminatedResult) return;

  const baseVariants = expandVariants(baseline);
  const nextVariants = expandVariants(candidate);

  if (baseVariants.length === 1 && nextVariants.length === 1) {
    compareSingleSchemas(
      baseVariants[0] as JsonSchema,
      nextVariants[0] as JsonSchema,
      path,
      direction,
      collector,
      subject,
      override,
    );
    return;
  }

  // Union containment: input requires baseline ⊆ candidate; output requires candidate ⊆ baseline.
  const sub = direction === "input" ? baseVariants : nextVariants;
  const sup = direction === "input" ? nextVariants : baseVariants;

  for (const variant of sub) {
    const matched = sup.some((target) => {
      const probe = createCollector();
      compareSingleSchemas(
        direction === "input" ? variant : target,
        direction === "input" ? target : variant,
        path,
        direction,
        probe,
        subject,
        override,
      );
      return probe.breaking.length === 0;
    });
    if (!matched) {
      collector.record(
        codes.breaking,
        "breaking",
        path,
        direction === "input"
          ? `input variant ${describeVariant(variant)} is no longer accepted by candidate schema`
          : `candidate output variant ${describeVariant(variant)} is not accepted by baseline schema`,
        direction === "input"
          ? "Ensure every baseline input variant remains accepted."
          : "Ensure every candidate output variant matches the baseline contract.",
        subject,
      );
    }
  }

  for (const extra of sup) {
    const covered = sub.some((member) => {
      const probe = createCollector();
      compareSingleSchemas(
        direction === "input" ? member : extra,
        direction === "input" ? extra : member,
        path,
        direction,
        probe,
        subject,
        override,
      );
      return probe.breaking.length === 0;
    });
    if (!covered) {
      collector.record(
        codes.additive,
        "additive",
        path,
        direction === "input"
          ? `input schema widened with variant ${describeVariant(extra)}`
          : `output schema narrowed by removing variant ${describeVariant(extra)}`,
        direction === "input"
          ? "Baseline inputs remain accepted."
          : "Remaining output variants satisfy the baseline contract.",
        subject,
      );
    }
  }
}

function tryCompareDiscriminatedUnions(
  baseline: JsonSchema,
  candidate: JsonSchema,
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  override?: CodeOverride,
): boolean {
  const baseKeyword = Array.isArray(baseline.oneOf)
    ? "oneOf"
    : Array.isArray(baseline.anyOf)
      ? "anyOf"
      : undefined;
  const nextKeyword = Array.isArray(candidate.oneOf)
    ? "oneOf"
    : Array.isArray(candidate.anyOf)
      ? "anyOf"
      : undefined;
  if (!baseKeyword || !nextKeyword) return false;

  const baseBranches = baseline[baseKeyword] as readonly JsonValue[];
  const nextBranches = candidate[nextKeyword] as readonly JsonValue[];
  if (!baseBranches.every(isPlainObject) || !nextBranches.every(isPlainObject)) return false;

  const discriminator = findDiscriminatorKey(baseBranches, nextBranches);
  if (!discriminator) return false;

  const codes = override ?? (direction === "input" ? INPUT_CODES : OUTPUT_CODES);
  const baseMap = indexByDiscriminator(baseBranches, discriminator);
  const nextMap = indexByDiscriminator(nextBranches, discriminator);
  if (!baseMap || !nextMap) return false;

  for (const [valueKey, baseBranch] of baseMap) {
    const nextBranch = nextMap.get(valueKey);
    if (!nextBranch) {
      collector.record(
        direction === "input" ? codes.breaking : codes.additive,
        direction === "input" ? "breaking" : "additive",
        `${path}[${baseKeyword}:${valueKey}]`,
        direction === "input"
          ? `union branch ${discriminator}=${valueKey} was removed from input`
          : `union branch ${discriminator}=${valueKey} was removed from output`,
        direction === "input"
          ? "Keep union branches accepted by baseline clients."
          : "Baseline clients accept the remaining output branches.",
        subject,
      );
      continue;
    }
    compareJsonSchemas(
      baseBranch,
      nextBranch,
      `${path}[${nextKeyword}:${valueKey}]`,
      direction,
      collector,
      subject,
      override,
    );
  }

  for (const valueKey of nextMap.keys()) {
    if (baseMap.has(valueKey)) continue;
    collector.record(
      direction === "input" ? codes.additive : codes.breaking,
      direction === "input" ? "additive" : "breaking",
      `${path}[${nextKeyword}:${valueKey}]`,
      direction === "input"
        ? `union branch ${discriminator}=${valueKey} was added to input`
        : `union branch ${discriminator}=${valueKey} was added to output`,
      direction === "input"
        ? "Existing union branches remain valid."
        : "Baseline clients cannot safely handle unknown discriminated union branches.",
      subject,
    );
  }

  return true;
}

function findDiscriminatorKey(
  baseBranches: readonly JsonSchema[],
  nextBranches: readonly JsonSchema[],
): string | undefined {
  const first = baseBranches[0];
  if (!first || first.type !== "object" || !isPlainObject(first.properties)) return undefined;
  for (const key of Object.keys(first.properties).sort()) {
    if (indexByDiscriminator(baseBranches, key) && indexByDiscriminator(nextBranches, key)) {
      return key;
    }
  }
  return undefined;
}

function indexByDiscriminator(
  branches: readonly JsonSchema[],
  key: string,
): Map<string, JsonSchema> | undefined {
  const indexed = new Map<string, JsonSchema>();
  for (const branch of branches) {
    if (branch.type !== "object" || !isPlainObject(branch.properties)) return undefined;
    const prop = branch.properties[key];
    if (!isPlainObject(prop) || !Object.hasOwn(prop, "const")) return undefined;
    const value = prop.const;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      return undefined;
    }
    const label = String(value);
    if (indexed.has(label)) return undefined;
    indexed.set(label, branch);
  }
  return indexed;
}

function compareSingleSchemas(
  baseline: JsonSchema,
  candidate: JsonSchema,
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  override?: CodeOverride,
): void {
  const codes = override ?? (direction === "input" ? INPUT_CODES : OUTPUT_CODES);
  const base = stripAnnotations(baseline);
  const next = stripAnnotations(candidate);

  if (canonicalJson(base) === canonicalJson(next)) return;

  if (isWildcardSchema(base) || isWildcardSchema(next)) {
    compareJsonSchemas(base, next, path, direction, collector, subject, override);
    return;
  }

  const baseEnum = readEnumValues(base);
  const nextEnum = readEnumValues(next);
  if (baseEnum || nextEnum) {
    if (baseEnum && nextEnum) {
      compareEnumSets(baseEnum, nextEnum, path, direction, collector, subject, codes);
      return;
    }
    // Comparing an enum against an open primitive of the same/super type.
    const openSchema = baseEnum ? next : base;
    const enumValues = (baseEnum ?? nextEnum) as readonly JsonValue[];
    const enumMatchesOpen = enumValues.every((value) =>
      valueSatisfiesOpenSchema(value, openSchema),
    );
    if (!enumMatchesOpen) {
      collector.record(
        codes.breaking,
        "breaking",
        path,
        "enum values are incompatible with the compared type",
        "Keep enum values compatible with the baseline schema.",
        subject,
      );
      return;
    }
    const narrowedToEnum =
      (direction === "input" && !baseEnum && Boolean(nextEnum)) ||
      (direction === "output" && Boolean(baseEnum) && !nextEnum);
    collector.record(
      narrowedToEnum ? codes.breaking : codes.additive,
      narrowedToEnum ? "breaking" : "additive",
      path,
      narrowedToEnum
        ? direction === "input"
          ? "input was restricted from an open type to a fixed enum"
          : "output was widened from a fixed enum to an open type"
        : direction === "input"
          ? "input was widened from a fixed enum to an open type"
          : "output was narrowed from an open type to a fixed enum",
      narrowedToEnum
        ? "Avoid narrowing inputs or widening outputs across enum boundaries."
        : "Change preserves compatibility with baseline callers.",
      subject,
    );
    return;
  }

  const baseType = typeof base.type === "string" ? base.type : undefined;
  const nextType = typeof next.type === "string" ? next.type : undefined;

  if (baseType !== nextType) {
    if (baseType === "integer" && nextType === "number") {
      if (direction === "input") {
        collector.record(
          codes.additive,
          "additive",
          path,
          "input type widened from integer to number",
          "Baseline integer inputs remain accepted.",
          subject,
        );
        compareNumberConstraints(base, next, path, direction, collector, subject, codes);
        return;
      }
      collector.record(
        codes.breaking,
        "breaking",
        path,
        "output type widened from integer to number",
        "Keep returning integers expected by baseline clients.",
        subject,
      );
      return;
    }
    if (baseType === "number" && nextType === "integer") {
      if (direction === "output") {
        collector.record(
          codes.additive,
          "additive",
          path,
          "output type narrowed from number to integer",
          "Integers satisfy baseline number expectations.",
          subject,
        );
        compareNumberConstraints(base, next, path, direction, collector, subject, codes);
        return;
      }
      collector.record(
        codes.breaking,
        "breaking",
        path,
        "input type narrowed from number to integer",
        "Baseline clients may send non-integer numbers.",
        subject,
      );
      return;
    }
    collector.record(
      codes.breaking,
      "breaking",
      path,
      `schema type changed from ${JSON.stringify(baseType ?? "unknown")} to ${JSON.stringify(nextType ?? "unknown")}`,
      "Preserve field types across staggered deployments or introduce a new field/operation.",
      subject,
    );
    return;
  }

  if (baseType === "object") {
    compareObjectSchemas(base, next, path, direction, collector, subject, override);
    return;
  }
  if (baseType === "array") {
    compareArraySchemas(base, next, path, direction, collector, subject, override);
    return;
  }
  if (baseType === "string") {
    compareStringConstraints(base, next, path, direction, collector, subject, codes);
    return;
  }
  if (baseType === "number" || baseType === "integer") {
    compareNumberConstraints(base, next, path, direction, collector, subject, codes);
  }
}

function compareEnumSets(
  baseline: readonly JsonValue[],
  candidate: readonly JsonValue[],
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  codes: CodeOverride,
): void {
  const baseKeys = new Map(baseline.map((value) => [canonicalJson(value), value]));
  const nextKeys = new Map(candidate.map((value) => [canonicalJson(value), value]));

  for (const [key, value] of baseKeys) {
    if (nextKeys.has(key)) continue;
    collector.record(
      direction === "input" ? codes.breaking : codes.additive,
      direction === "input" ? "breaking" : "additive",
      path,
      direction === "input"
        ? `allowed input value ${JSON.stringify(value)} was removed`
        : `possible output value ${JSON.stringify(value)} was removed`,
      direction === "input"
        ? "Keep accepting baseline enum values."
        : "Remaining output enum values match baseline clients.",
      subject,
    );
  }

  for (const [key, value] of nextKeys) {
    if (baseKeys.has(key)) continue;
    collector.record(
      direction === "input" ? codes.additive : codes.breaking,
      direction === "input" ? "additive" : "breaking",
      path,
      direction === "input"
        ? `allowed input value ${JSON.stringify(value)} was added`
        : `new output value ${JSON.stringify(value)} was added`,
      direction === "input"
        ? "Adding accepted input enum values is backward-compatible."
        : "Baseline clients may not handle the new output enum value.",
      subject,
    );
  }
}

function compareObjectSchemas(
  baseline: JsonSchema,
  candidate: JsonSchema,
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  override?: CodeOverride,
): void {
  const codes = override ?? (direction === "input" ? INPUT_CODES : OUTPUT_CODES);
  const baseProps = isPlainObject(baseline.properties) ? baseline.properties : {};
  const nextProps = isPlainObject(candidate.properties) ? candidate.properties : {};
  const baseRequired = readRequired(baseline);
  const nextRequired = readRequired(candidate);

  const allKeys = new Set([...Object.keys(baseProps), ...Object.keys(nextProps)]);
  for (const key of [...allKeys].sort()) {
    const propPath = `${path}.properties.${key}`;
    const hasBase = Object.hasOwn(baseProps, key);
    const hasNext = Object.hasOwn(nextProps, key);
    const reqBase = baseRequired.has(key);
    const reqNext = nextRequired.has(key);

    if (hasBase && !hasNext) {
      collector.record(
        direction === "input"
          ? "SHIP_COMPAT_INPUT_FIELD_REMOVED"
          : "SHIP_COMPAT_OUTPUT_FIELD_REMOVED",
        "breaking",
        propPath,
        direction === "input"
          ? `input field ${JSON.stringify(key)} was removed`
          : `output field ${JSON.stringify(key)} was removed`,
        direction === "input"
          ? "Keep accepting baseline input fields until older clients stop sending them."
          : "Keep returning baseline output fields until older clients stop reading them.",
        subject,
      );
      continue;
    }

    if (!hasBase && hasNext) {
      if (direction === "input") {
        if (reqNext) {
          collector.record(
            "SHIP_COMPAT_INPUT_REQUIRED_FIELD_ADDED",
            "breaking",
            propPath,
            `required input field ${JSON.stringify(key)} was added`,
            "Make the new input field optional or provide a default before requiring it.",
            subject,
          );
        } else {
          collector.record(
            "SHIP_COMPAT_INPUT_OPTIONAL_FIELD_ADDED",
            "additive",
            propPath,
            `optional input field ${JSON.stringify(key)} was added`,
            "Baseline clients that omit this field remain valid.",
            subject,
          );
        }
      } else {
        collector.record(
          "SHIP_COMPAT_OUTPUT_FIELD_ADDED",
          "additive",
          propPath,
          `output field ${JSON.stringify(key)} was added`,
          "JSON clients safely ignore unknown additive response fields.",
          subject,
        );
      }
      continue;
    }

    if (!reqBase && reqNext) {
      collector.record(
        direction === "input"
          ? "SHIP_COMPAT_INPUT_FIELD_BECAME_REQUIRED"
          : "SHIP_COMPAT_OUTPUT_FIELD_BECAME_REQUIRED",
        direction === "input" ? "breaking" : "additive",
        propPath,
        direction === "input"
          ? `input field ${JSON.stringify(key)} became required`
          : `output field ${JSON.stringify(key)} became required`,
        direction === "input"
          ? "Keep baseline optional input fields optional or supply a default."
          : "Always returning a previously optional output field is backward-compatible.",
        subject,
      );
    } else if (reqBase && !reqNext) {
      collector.record(
        direction === "input"
          ? "SHIP_COMPAT_INPUT_FIELD_BECAME_OPTIONAL"
          : "SHIP_COMPAT_OUTPUT_FIELD_BECAME_OPTIONAL",
        direction === "input" ? "additive" : "breaking",
        propPath,
        direction === "input"
          ? `input field ${JSON.stringify(key)} became optional`
          : `output field ${JSON.stringify(key)} became optional`,
        direction === "input"
          ? "Baseline clients that send this field remain valid."
          : "Baseline clients expect this output field to always be present.",
        subject,
      );
    }

    const basePropSchema = baseProps[key];
    const nextPropSchema = nextProps[key];
    if (isPlainObject(basePropSchema) && isPlainObject(nextPropSchema)) {
      compareJsonSchemas(
        basePropSchema,
        nextPropSchema,
        propPath,
        direction,
        collector,
        subject,
        override,
      );
    }
  }

  // Output objects from Zod 4 carry `additionalProperties: false`, which must NOT
  // block additive response fields. Only compare record/map schemas on output.
  const baseAdditional = baseline.additionalProperties;
  const nextAdditional = candidate.additionalProperties;

  if (direction === "input") {
    if (baseAdditional !== false && nextAdditional === false) {
      collector.record(
        codes.breaking,
        "breaking",
        `${path}.additionalProperties`,
        "input object now rejects additional properties",
        "Keep allowing additional properties until older clients stop sending extra fields.",
        subject,
      );
    } else if (baseAdditional === false && nextAdditional !== false) {
      collector.record(
        codes.additive,
        "additive",
        `${path}.additionalProperties`,
        "input object now permits additional properties",
        "Baseline inputs remain valid.",
        subject,
      );
    } else if (isPlainObject(baseAdditional) && isPlainObject(nextAdditional)) {
      compareJsonSchemas(
        baseAdditional,
        nextAdditional,
        `${path}.additionalProperties`,
        direction,
        collector,
        subject,
        override,
      );
    } else if (
      !isPlainObject(baseAdditional) &&
      baseAdditional !== false &&
      isPlainObject(nextAdditional)
    ) {
      collector.record(
        codes.breaking,
        "breaking",
        `${path}.additionalProperties`,
        "input object restricted additional properties to a narrower schema",
        "Keep additional properties unconstrained or match the baseline record schema.",
        subject,
      );
    }
  } else if (isPlainObject(baseAdditional) && isPlainObject(nextAdditional)) {
    compareJsonSchemas(
      baseAdditional,
      nextAdditional,
      `${path}.additionalProperties`,
      direction,
      collector,
      subject,
      override,
    );
  } else if (
    isPlainObject(baseAdditional) &&
    (nextAdditional === undefined || nextAdditional === true)
  ) {
    collector.record(
      codes.breaking,
      "breaking",
      `${path}.additionalProperties`,
      "output object widened typed additional properties to unconstrained values",
      "Keep output additional properties compatible with the baseline record schema.",
      subject,
    );
  } else if (isPlainObject(baseAdditional) && nextAdditional === false) {
    for (const key of Object.keys(nextProps).sort()) {
      if (Object.hasOwn(baseProps, key)) continue;
      const propSchema = nextProps[key];
      if (isPlainObject(propSchema)) {
        compareJsonSchemas(
          baseAdditional,
          propSchema,
          `${path}.properties.${key}`,
          "output",
          collector,
          subject,
          override,
        );
      }
    }
    collector.record(
      codes.additive,
      "additive",
      `${path}.additionalProperties`,
      "output object narrowed typed additional properties to disallow extra keys",
      "Baseline clients expecting the record schema remain compatible with declared properties.",
      subject,
    );
  } else if (
    (baseAdditional === false || baseAdditional === undefined || baseAdditional === true) &&
    isPlainObject(nextAdditional)
  ) {
    collector.record(
      codes.additive,
      "additive",
      `${path}.additionalProperties`,
      "output object narrowed additional properties to a typed record schema",
      "Baseline clients accept values conforming to the narrower record schema.",
      subject,
    );
  }
}

function compareArraySchemas(
  baseline: JsonSchema,
  candidate: JsonSchema,
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  override?: CodeOverride,
): void {
  const codes = override ?? (direction === "input" ? INPUT_CODES : OUTPUT_CODES);

  if (isPlainObject(baseline.items) && isPlainObject(candidate.items)) {
    compareJsonSchemas(
      baseline.items,
      candidate.items,
      `${path}.items`,
      direction,
      collector,
      subject,
      override,
    );
  } else if (
    baseline.items !== candidate.items &&
    (isPlainObject(baseline.items) || isPlainObject(candidate.items))
  ) {
    collector.record(
      codes.breaking,
      "breaking",
      `${path}.items`,
      "array items schema changed between typed and untyped/tuple form",
      "Preserve array element schemas across staggered deployments.",
      subject,
    );
  }

  const basePrefix = Array.isArray(baseline.prefixItems) ? baseline.prefixItems : undefined;
  const nextPrefix = Array.isArray(candidate.prefixItems) ? candidate.prefixItems : undefined;
  if (basePrefix || nextPrefix) {
    if (!basePrefix || !nextPrefix || basePrefix.length !== nextPrefix.length) {
      collector.record(
        codes.breaking,
        "breaking",
        `${path}.prefixItems`,
        "tuple element structure changed",
        "Preserve tuple length and element positions across staggered deployments.",
        subject,
      );
    } else {
      for (let index = 0; index < basePrefix.length; index += 1) {
        const baseItem = basePrefix[index];
        const nextItem = nextPrefix[index];
        if (isPlainObject(baseItem) && isPlainObject(nextItem)) {
          compareJsonSchemas(
            baseItem,
            nextItem,
            `${path}.prefixItems[${index}]`,
            direction,
            collector,
            subject,
            override,
          );
        }
      }
    }
  }

  compareNumericBound(
    baseline,
    candidate,
    "minItems",
    "min",
    `${path}.minItems`,
    direction,
    collector,
    subject,
    codes,
  );
  compareNumericBound(
    baseline,
    candidate,
    "maxItems",
    "max",
    `${path}.maxItems`,
    direction,
    collector,
    subject,
    codes,
  );

  const baseUnique = baseline.uniqueItems === true;
  const nextUnique = candidate.uniqueItems === true;
  if (baseUnique !== nextUnique) {
    const tightening = !baseUnique && nextUnique;
    const isBreaking = direction === "input" ? tightening : !tightening;
    collector.record(
      isBreaking ? codes.breaking : codes.additive,
      isBreaking ? "breaking" : "additive",
      `${path}.uniqueItems`,
      `uniqueItems changed from ${baseUnique} to ${nextUnique}`,
      isBreaking
        ? "Avoid tightening input uniqueness or dropping output uniqueness guarantees."
        : "Change preserves compatibility with baseline clients.",
      subject,
    );
  }
}

function compareStringConstraints(
  baseline: JsonSchema,
  candidate: JsonSchema,
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  codes: CodeOverride,
): void {
  compareNumericBound(
    baseline,
    candidate,
    "minLength",
    "min",
    `${path}.minLength`,
    direction,
    collector,
    subject,
    codes,
  );
  compareNumericBound(
    baseline,
    candidate,
    "maxLength",
    "max",
    `${path}.maxLength`,
    direction,
    collector,
    subject,
    codes,
  );
  compareConstraintToken(
    baseline,
    candidate,
    "pattern",
    `${path}.pattern`,
    direction,
    collector,
    subject,
    codes,
  );
  compareConstraintToken(
    baseline,
    candidate,
    "format",
    `${path}.format`,
    direction,
    collector,
    subject,
    codes,
  );
}

function compareNumberConstraints(
  baseline: JsonSchema,
  candidate: JsonSchema,
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  codes: CodeOverride,
): void {
  compareNumericBound(
    baseline,
    candidate,
    "minimum",
    "min",
    `${path}.minimum`,
    direction,
    collector,
    subject,
    codes,
  );
  compareNumericBound(
    baseline,
    candidate,
    "exclusiveMinimum",
    "min",
    `${path}.exclusiveMinimum`,
    direction,
    collector,
    subject,
    codes,
  );
  compareNumericBound(
    baseline,
    candidate,
    "maximum",
    "max",
    `${path}.maximum`,
    direction,
    collector,
    subject,
    codes,
  );
  compareNumericBound(
    baseline,
    candidate,
    "exclusiveMaximum",
    "max",
    `${path}.exclusiveMaximum`,
    direction,
    collector,
    subject,
    codes,
  );
  compareConstraintToken(
    baseline,
    candidate,
    "multipleOf",
    `${path}.multipleOf`,
    direction,
    collector,
    subject,
    codes,
  );
}

function compareNumericBound(
  baseline: JsonSchema,
  candidate: JsonSchema,
  keyword: string,
  kind: "min" | "max",
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  codes: CodeOverride,
): void {
  const baseValue = typeof baseline[keyword] === "number" ? baseline[keyword] : undefined;
  const nextValue = typeof candidate[keyword] === "number" ? candidate[keyword] : undefined;
  if (baseValue === nextValue) return;

  let tightened: boolean;
  if (baseValue === undefined && nextValue !== undefined) {
    tightened = true;
  } else if (baseValue !== undefined && nextValue === undefined) {
    tightened = false;
  } else if (baseValue !== undefined && nextValue !== undefined) {
    tightened = kind === "min" ? nextValue > baseValue : nextValue < baseValue;
  } else {
    return;
  }

  const isBreaking = direction === "input" ? tightened : !tightened;
  collector.record(
    isBreaking ? codes.breaking : codes.additive,
    isBreaking ? "breaking" : "additive",
    path,
    `${keyword} changed from ${String(baseValue ?? "none")} to ${String(nextValue ?? "none")}`,
    isBreaking
      ? direction === "input"
        ? `Keep ${keyword} at least as permissive as the baseline input schema.`
        : `Preserve the baseline output ${keyword} guarantee.`
      : "Constraint change preserves compatibility with baseline clients.",
    subject,
  );
}

function compareConstraintToken(
  baseline: JsonSchema,
  candidate: JsonSchema,
  keyword: string,
  path: string,
  direction: SchemaDirection,
  collector: ChangeCollector,
  subject: SubjectContext,
  codes: CodeOverride,
): void {
  const baseValue = baseline[keyword];
  const nextValue = candidate[keyword];
  if (canonicalJson(baseValue) === canonicalJson(nextValue)) return;

  const added = baseValue === undefined && nextValue !== undefined;
  const removed = baseValue !== undefined && nextValue === undefined;
  let isBreaking: boolean;
  if (added) isBreaking = direction === "input";
  else if (removed) isBreaking = direction === "output";
  else isBreaking = true;

  collector.record(
    isBreaking ? codes.breaking : codes.additive,
    isBreaking ? "breaking" : "additive",
    path,
    `${keyword} changed from ${JSON.stringify(baseValue ?? null)} to ${JSON.stringify(nextValue ?? null)}`,
    isBreaking
      ? `Avoid changing ${keyword} in a way that rejects baseline inputs or breaks baseline outputs.`
      : `Constraint change on ${keyword} preserves compatibility with baseline clients.`,
    subject,
  );
}

function expandVariants(schema: JsonSchema): readonly JsonSchema[] {
  const cleaned = stripAnnotations(schema);
  if (Array.isArray(cleaned.oneOf)) {
    return cleaned.oneOf.filter(isPlainObject).flatMap((member) => expandVariants(member));
  }
  if (Array.isArray(cleaned.anyOf)) {
    return cleaned.anyOf.filter(isPlainObject).flatMap((member) => expandVariants(member));
  }
  if (Array.isArray(cleaned.type)) {
    const variants: JsonSchema[] = [];
    for (const rawType of cleaned.type) {
      if (typeof rawType !== "string") continue;
      variants.push(pickKeywordsForType(cleaned, rawType));
    }
    return variants.length > 0 ? variants : [cleaned];
  }
  return [cleaned];
}

function pickKeywordsForType(schema: JsonSchema, type: string): JsonSchema {
  const result: Record<string, JsonValue> = { type };
  for (const [key, value] of Object.entries(schema)) {
    if (key === "type") continue;
    if (key === "const" || key === "enum") {
      result[key] = value;
      continue;
    }
    if (type === "string" && STRING_KEYWORDS.has(key)) result[key] = value;
    else if ((type === "number" || type === "integer") && NUMBER_KEYWORDS.has(key)) {
      result[key] = value;
    } else if (type === "array" && ARRAY_KEYWORDS.has(key)) result[key] = value;
    else if (type === "object" && OBJECT_KEYWORDS.has(key)) result[key] = value;
  }
  return result;
}

function stripAnnotations(schema: JsonSchema): JsonSchema {
  const entries = Object.entries(schema).filter(([key]) => !NON_STRUCTURAL_KEYWORDS.has(key));
  return Object.fromEntries(entries);
}

function isWildcardSchema(schema: JsonSchema): boolean {
  return Object.keys(schema).length === 0;
}

function readRequired(schema: JsonSchema): Set<string> {
  if (!Array.isArray(schema.required)) return new Set();
  return new Set(schema.required.filter((item): item is string => typeof item === "string"));
}

function readEnumValues(schema: JsonSchema): readonly JsonValue[] | undefined {
  if (Object.hasOwn(schema, "const")) return [schema.const];
  if (Array.isArray(schema.enum)) return schema.enum;
  return undefined;
}

function valueSatisfiesOpenSchema(value: JsonValue, schema: JsonSchema): boolean {
  if (!valueMatchesPrimitiveType(value, schema.type)) return false;
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern, "u").test(value)) return false;
      } catch {
        return false;
      }
    }
    if (typeof schema.format === "string" && !matchesStringFormat(value, schema.format)) {
      return false;
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      return false;
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      return false;
    }
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const ratio = value / schema.multipleOf;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) return false;
    }
  }
  return true;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function matchesStringFormat(value: string, format: string): boolean {
  if (format === "date") {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
    if (!match) return false;
    return isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
  }
  if (format === "date-time") {
    const match =
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/iu.exec(
        value,
      );
    if (!match) return false;
    if (!isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) return false;
    if (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59) return false;
    if (match[7] !== undefined && (Number(match[7]) > 23 || Number(match[8]) > 59)) return false;
    return true;
  }
  if (format === "uuid") {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
  }
  if (format === "email") {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value);
  }
  if (format === "uri" || format === "url") {
    try {
      new URL(value);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function valueMatchesPrimitiveType(value: JsonValue, type: JsonValue | undefined): boolean {
  if (typeof type !== "string") return true;
  if (type === "null") return value === null;
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "number") return typeof value === "number";
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isPlainObject(value);
  return false;
}

function describeVariant(variant: JsonSchema): string {
  if (typeof variant.type === "string") {
    if (Object.hasOwn(variant, "const")) return `${variant.type}(${JSON.stringify(variant.const)})`;
    return variant.type;
  }
  return canonicalJson(variant);
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
  return `{${entries.join(",")}}`;
}

function setsEqual<TValue>(left: ReadonlySet<TValue>, right: ReadonlySet<TValue>): boolean {
  return left.size === right.size && isSubset(left, right);
}

function isSubset<TValue>(subset: ReadonlySet<TValue>, superset: ReadonlySet<TValue>): boolean {
  for (const item of subset) {
    if (!superset.has(item)) return false;
  }
  return true;
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

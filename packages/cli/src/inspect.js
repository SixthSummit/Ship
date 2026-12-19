import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  fingerprintClientContract,
  isWebhookTransport,
  projectClientContract,
} from "@sixthsummit/ship-contract/project";
import { ContractProjectionError } from "@sixthsummit/ship-contract/schema";
import {
  assertKind,
  findNode,
  GRAPH_CLI_EXIT,
  GraphCliError,
  loadApplication,
  projectAffected,
  projectPermissions,
  readGraphChannels,
  readGraphJobs,
  readOperationCacheExt,
  readOperationJobsExt,
} from "./graph.js";

/** @typedef {import("@sixthsummit/ship-core").AnyModule} AnyModule */
/** @typedef {import("@sixthsummit/ship-core").ApplicationGraph} ApplicationGraph */
/** @typedef {import("@sixthsummit/ship-core").CompiledApplication<string, readonly AnyModule[]>} LoadedApplication */
/** @typedef {import("./graph.js").GraphKind} GraphKind */
/** @typedef {import("./graph.js").AffectedGraphSurface} AffectedGraphSurface */
/**
 * @typedef {object} InspectionOptions
 * @property {string=} cwd
 * @property {string=} appPath
 * @property {LoadedApplication=} application
 * @property {() => Date=} now
 */
/**
 * @typedef {InspectionOptions & {
 *   moduleId?: string,
 *   query?: string,
 *   transportKind?: string,
 *   accessKind?: string,
 *   transactionMode?: string,
 *   limit?: number,
 *   offset?: number,
 * }} ListOperationsOptions
 */
/**
 * @typedef {InspectionOptions & {
 *   operationIds?: readonly string[],
 *   moduleId?: string,
 *   includeWebhooks?: boolean,
 *   limit?: number,
 *   offset?: number,
 * }} InspectContractOptions
 */

export const INSPECTION_SCHEMA_VERSION = 1;
export const DEFAULT_INSPECTION_LIMIT = 50;
export const MAX_INSPECTION_LIMIT = 200;

const DEFAULT_APP_PATH = "ship.config.ts";
const AFFECTED_RELATIONSHIPS = Object.freeze({
  app: Object.freeze(["all declared modules, operations, and providers"]),
  module: Object.freeze(["reverse module imports", "owned operations and providers"]),
  operation: Object.freeze([
    "declared cache invalidation tag edges (write -> tagged cached reads)",
  ]),
  job: Object.freeze(["declared cache invalidation tag edges (write -> tagged cached reads)"]),
  channel: Object.freeze(["declared channel publisher operations"]),
  provider: Object.freeze([
    "reverse provider dependencies",
    "operations declaring those providers",
  ]),
});
const AFFECTED_LIMITATIONS = Object.freeze([
  "Follows declared application graph edges only.",
  "Does not trace arbitrary source-file imports, test file ownership, or live runtime behavior.",
]);

/**
 * Compile and validate an application without writing files to disk.
 *
 * @param {InspectionOptions} [options]
 */
export async function inspectCheckApp(options = {}) {
  const { application, entryPoint, generatedAt } = await resolveInspectionTarget(options);
  const graph = application.graph;
  const channels = readGraphChannels(graph);
  const jobs = readGraphJobs(graph);
  const warnings = application.diagnostics ?? graph.diagnostics ?? [];
  return deepFreeze({
    schemaVersion: INSPECTION_SCHEMA_VERSION,
    ok: true,
    appId: graph.appId,
    entryPoint,
    generatedAt,
    summary: {
      modules: graph.modules.length,
      operations: graph.operations.length,
      providers: graph.providers.length,
      channels: channels.length,
      jobs: jobs.length,
    },
    errors: [],
    warnings: warnings.map((item) => ({ ...item })),
  });
}

/**
 * Return bounded, filterable operation summaries (including non-HTTP operations).
 *
 * @param {ListOperationsOptions} [options]
 */
export async function listOperations(options = {}) {
  const pagination = clampPagination(options);
  const { application, entryPoint, generatedAt } = await resolveInspectionTarget(options);
  const graph = application.graph;
  const normalizedQuery =
    typeof options.query === "string" && options.query.trim().length > 0
      ? options.query.trim().toLowerCase()
      : undefined;

  const matched = [...graph.operations]
    .sort((left, right) => left.id.localeCompare(right.id))
    .filter((operation) => {
      if (options.moduleId !== undefined && operation.moduleId !== options.moduleId) {
        return false;
      }
      if (normalizedQuery !== undefined) {
        const idMatches = operation.id.toLowerCase().includes(normalizedQuery);
        const bindingMatches =
          typeof operation.transport?.binding === "string" &&
          operation.transport.binding.toLowerCase().includes(normalizedQuery);
        if (!idMatches && !bindingMatches) return false;
      }
      if (options.transportKind !== undefined) {
        if (options.transportKind === "none") {
          if (operation.transport !== undefined) return false;
        } else if (options.transportKind === "webhook") {
          if (!isWebhookTransport(operation.transport)) return false;
        } else if (operation.transport?.kind !== options.transportKind) {
          return false;
        }
      }
      if (options.accessKind !== undefined && operation.access?.kind !== options.accessKind) {
        return false;
      }
      if (options.transactionMode !== undefined) {
        const mode =
          typeof operation.transaction === "string"
            ? operation.transaction
            : operation.transaction?.mode;
        if (mode !== options.transactionMode) return false;
      }
      return true;
    })
    .map(summarizeOperation);

  const page = matched.slice(pagination.offset, pagination.offset + pagination.limit);
  const truncated = pagination.offset + page.length < matched.length;
  return deepFreeze({
    schemaVersion: INSPECTION_SCHEMA_VERSION,
    ok: true,
    appId: graph.appId,
    entryPoint,
    generatedAt,
    total: matched.length,
    offset: pagination.offset,
    limit: pagination.limit,
    truncated,
    nextOffset: truncated ? pagination.offset + page.length : null,
    operations: page,
  });
}

/**
 * Inspect an app, module, operation, provider, channel, or job graph node with
 * projected client schemas when available and explicit exclusion details.
 *
 * @param {GraphKind} kind
 * @param {string | undefined} id
 * @param {InspectionOptions} [options]
 */
export async function inspectNode(kind, id, options = {}) {
  assertKind(kind);
  const { application, entryPoint, generatedAt } = await resolveInspectionTarget(options);
  const graph = application.graph;
  const node = findNode(graph, kind, id);
  const nodeId = kind === "app" ? node.appId : node.id;

  /** @type {Record<string, unknown>} */
  const extras = {};
  if (kind === "app" || kind === "module") {
    extras.permissions = projectPermissions(graph, kind === "module" ? nodeId : undefined);
  }
  if (kind === "operation" || kind === "job" || kind === "channel") {
    extras.contract = projectNodeContract(application, graph, kind, nodeId, node);
  }

  return deepFreeze({
    schemaVersion: INSPECTION_SCHEMA_VERSION,
    ok: true,
    appId: graph.appId,
    entryPoint,
    generatedAt,
    kind,
    id: nodeId,
    node: sanitizeGraphValue(node),
    ...extras,
  });
}

/**
 * Return declared downstream impact for a graph node using the CLI's exact
 * `projectAffected` semantics.
 *
 * @param {GraphKind} kind
 * @param {string | undefined} id
 * @param {InspectionOptions} [options]
 */
export async function inspectAffected(kind, id, options = {}) {
  assertKind(kind);
  const { application, entryPoint, generatedAt } = await resolveInspectionTarget(options);
  const graph = application.graph;
  const root = findNode(graph, kind, id);
  const rootId = kind === "app" ? root.appId : root.id;
  const affected = projectAffected(graph, kind, rootId);
  return deepFreeze({
    schemaVersion: INSPECTION_SCHEMA_VERSION,
    ok: true,
    appId: graph.appId,
    entryPoint,
    generatedAt,
    kind,
    id: rootId,
    affected,
    relationshipsFollowed: [...AFFECTED_RELATIONSHIPS[kind]],
    limitations: [...AFFECTED_LIMITATIONS],
  });
}

/**
 * Return a bounded, optionally filtered client contract projection and its
 * complete-contract fingerprint without writing any generated files.
 *
 * @param {InspectContractOptions} [options]
 */
export async function inspectContract(options = {}) {
  const pagination = clampPagination(options);
  const { application, entryPoint, generatedAt } = await resolveInspectionTarget(options);
  const graph = application.graph;

  if (options.moduleId !== undefined) {
    findNode(graph, "module", options.moduleId);
  }
  const requestedOperationIds =
    options.operationIds !== undefined ? [...new Set(options.operationIds)] : undefined;
  if (requestedOperationIds !== undefined) {
    for (const operationId of requestedOperationIds) {
      findNode(graph, "operation", operationId);
    }
  }
  const requestedOpSet =
    requestedOperationIds !== undefined ? new Set(requestedOperationIds) : undefined;

  const fullContract = projectClientContract(application, {
    ...(options.includeWebhooks === true ? { includeWebhooks: true } : {}),
  });
  const fingerprint = fingerprintClientContract(fullContract);
  const projectedIds = new Set(fullContract.operations.map((operation) => operation.id));

  const excludedOperations = [...graph.operations]
    .sort((left, right) => left.id.localeCompare(right.id))
    .filter((operation) => {
      if (projectedIds.has(operation.id)) return false;
      if (options.moduleId !== undefined && operation.moduleId !== options.moduleId) return false;
      if (requestedOpSet !== undefined && !requestedOpSet.has(operation.id)) return false;
      return true;
    })
    .map((operation) => ({
      id: operation.id,
      reason: operationExclusionReason(operation),
    }));

  const moduleOperationIds =
    options.moduleId !== undefined
      ? new Set(
          graph.operations
            .filter((operation) => operation.moduleId === options.moduleId)
            .map((operation) => operation.id),
        )
      : undefined;
  const matched = fullContract.operations.filter((operation) => {
    if (moduleOperationIds !== undefined && !moduleOperationIds.has(operation.id)) return false;
    if (requestedOpSet !== undefined && !requestedOpSet.has(operation.id)) return false;
    return true;
  });

  const isFiltered = options.moduleId !== undefined || requestedOperationIds !== undefined;
  const page = matched.slice(pagination.offset, pagination.offset + pagination.limit);
  const truncated = pagination.offset + page.length < matched.length;

  return deepFreeze({
    schemaVersion: INSPECTION_SCHEMA_VERSION,
    ok: true,
    appId: fullContract.appId,
    entryPoint,
    generatedAt,
    complete: !isFiltered && !truncated,
    filtered: isFiltered,
    fingerprint,
    fingerprintScope: "complete-contract",
    totalOperations: matched.length,
    offset: pagination.offset,
    limit: pagination.limit,
    truncated,
    nextOffset: truncated ? pagination.offset + page.length : null,
    excludedOperations,
    contract: {
      ...fullContract,
      operations: page,
    },
  });
}

/** @param {InspectionOptions} options */
async function resolveInspectionTarget(options) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const rawAppPath = options.appPath ?? DEFAULT_APP_PATH;
  const resolvedAppPath = resolve(cwd, rawAppPath);
  const application = options.application ?? (await loadApplication({ cwd, appPath: rawAppPath }));
  const now = options.now ?? (() => new Date());
  return {
    application,
    entryPoint: formatEntryPoint(cwd, resolvedAppPath),
    generatedAt: now().toISOString(),
  };
}

/** @param {string} cwd @param {string} resolvedAppPath */
function formatEntryPoint(cwd, resolvedAppPath) {
  const rel = relative(cwd, resolvedAppPath);
  if (rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    return rel.split(sep).join("/");
  }
  return resolvedAppPath;
}

/** @param {{ limit?: number, offset?: number }} options */
function clampPagination(options) {
  const limit = options.limit ?? DEFAULT_INSPECTION_LIMIT;
  const offset = options.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_INSPECTION_LIMIT) {
    throw new GraphCliError(
      [
        {
          code: "SHIP_CLI_PAGINATION_INVALID",
          severity: "error",
          message: `limit must be an integer between 1 and ${MAX_INSPECTION_LIMIT}`,
          hint: `Pass a limit between 1 and ${MAX_INSPECTION_LIMIT}.`,
          path: "limit",
        },
      ],
      GRAPH_CLI_EXIT.usageOrLoadError,
    );
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new GraphCliError(
      [
        {
          code: "SHIP_CLI_PAGINATION_INVALID",
          severity: "error",
          message: "offset must be a non-negative integer",
          hint: "Pass an offset of 0 or greater.",
          path: "offset",
        },
      ],
      GRAPH_CLI_EXIT.usageOrLoadError,
    );
  }
  return { limit, offset };
}

function summarizeOperation(operation) {
  const cacheExt = readOperationCacheExt(operation);
  const cache = cacheExt.cache ?? operation.cache;
  const invalidates = cacheExt.invalidates ?? operation.invalidates ?? [];
  const job = readOperationJobsExt(operation);
  const transport = operation.transport
    ? {
        kind: operation.transport.kind,
        ...(operation.transport.binding ? { binding: operation.transport.binding } : {}),
        ...(isWebhookTransport(operation.transport) ? { webhook: true } : {}),
      }
    : { kind: "none" };
  return {
    id: operation.id,
    moduleId: operation.moduleId,
    transport,
    access: sanitizeGraphValue(operation.access),
    transaction: sanitizeGraphValue(operation.transaction),
    successStatus: operation.successStatus,
    errorCodes: (operation.errors ?? []).map((error) => error.code).sort(),
    dependencies: (operation.dependencies ?? []).map((item) => item.providerId).sort(),
    effects: (operation.effects ?? []).map((item) => item.id).sort(),
    ...(cache ? { cache: sanitizeGraphValue(cache) } : {}),
    ...(invalidates.length > 0 ? { invalidates: [...invalidates].sort() } : {}),
    ...(job ? { job: sanitizeGraphValue(job) } : {}),
  };
}

function projectNodeContract(application, graph, kind, nodeId, node) {
  let contract;
  try {
    contract = projectClientContract(application);
  } catch (error) {
    if (
      error instanceof ContractProjectionError ||
      (typeof error === "object" &&
        error !== null &&
        typeof error.code === "string" &&
        error.code.startsWith("SHIP_CONTRACT_"))
    ) {
      return {
        projected: false,
        excluded: false,
        errorCode: error.code,
        reason: error.message,
      };
    }
    throw error;
  }

  if (kind === "channel") {
    const channel = contract.channels[nodeId];
    if (!channel) {
      return {
        projected: false,
        excluded: true,
        exclusionReason: `channel ${JSON.stringify(nodeId)} is excluded from the client contract projection`,
      };
    }
    return {
      projected: true,
      excluded: false,
      payload: channel.payload,
    };
  }

  const operation = contract.operations.find((entry) => entry.id === nodeId);
  if (!operation) {
    const graphOp =
      kind === "operation" ? node : graph.operations.find((entry) => entry.id === nodeId);
    return {
      projected: false,
      excluded: true,
      exclusionReason: graphOp
        ? operationExclusionReason(graphOp)
        : `operation ${JSON.stringify(nodeId)} is excluded from the client contract projection`,
    };
  }
  return {
    projected: true,
    excluded: false,
    input: operation.input,
    success: operation.success,
    errors: operation.errors,
    ...(operation.response ? { response: operation.response } : {}),
  };
}

function operationExclusionReason(operation) {
  if (isWebhookTransport(operation.transport)) {
    return "Inbound webhook operations are provider-facing and excluded from the default browser client contract (ADR-0009, ADR-0018).";
  }
  return "Excluded from the client contract projection by a registered extension.";
}

function sanitizeGraphValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
}

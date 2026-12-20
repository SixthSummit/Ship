import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  formatBoundedToolResult,
  runInspectionWorker,
  type WorkspaceConfig,
} from "./runner.js";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const nodeKindSchema = z.enum(["app", "module", "operation", "provider", "channel", "job"]);

const checkAppInputSchema = z.object({});

const listOperationsInputSchema = z.object({
  moduleId: z.string().min(1).optional(),
  query: z.string().min(1).optional(),
  transportKind: z.string().min(1).optional(),
  accessKind: z.string().min(1).optional(),
  transactionMode: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
});

const inspectNodeInputSchema = z.object({
  kind: nodeKindSchema,
  id: z.string().min(1).optional(),
});

const affectedInputSchema = z.object({
  kind: nodeKindSchema,
  id: z.string().min(1).optional(),
});

const getContractInputSchema = z.object({
  operationIds: z.array(z.string().min(1)).max(200).optional(),
  moduleId: z.string().min(1).optional(),
  includeWebhooks: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
});

export interface CreateShipMcpServerOptions extends Partial<WorkspaceConfig> {
  readonly version?: string;
}

/**
 * Parse CLI arguments and environment variables for `ship-mcp-server`.
 */
export function parseCliConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): WorkspaceConfig {
  let workspace = env.SHIP_MCP_WORKSPACE !== undefined ? env.SHIP_MCP_WORKSPACE : process.cwd();
  if (workspace.trim().length === 0) {
    throw new Error("SHIP_MCP_WORKSPACE must be a non-empty directory path");
  }
  let appPath = env.SHIP_MCP_APP ?? "ship.config.ts";
  let timeoutMs = env.SHIP_MCP_TIMEOUT_MS
    ? parsePositiveInt(env.SHIP_MCP_TIMEOUT_MS, "SHIP_MCP_TIMEOUT_MS")
    : DEFAULT_TIMEOUT_MS;
  let maxOutputBytes = env.SHIP_MCP_MAX_OUTPUT_BYTES
    ? parsePositiveInt(env.SHIP_MCP_MAX_OUTPUT_BYTES, "SHIP_MCP_MAX_OUTPUT_BYTES", 128)
    : DEFAULT_MAX_OUTPUT_BYTES;

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] as string;
    const eqIndex = raw.indexOf("=");
    const flag = eqIndex === -1 ? raw : raw.slice(0, eqIndex);
    const readValue = (): string => {
      if (eqIndex !== -1) return raw.slice(eqIndex + 1);
      const next = argv[index + 1];
      if (next === undefined) {
        throw new Error(`Missing value for ${flag}`);
      }
      index += 1;
      return next;
    };

    switch (flag) {
      case "--workspace": {
        workspace = readValue();
        if (workspace.trim().length === 0) {
          throw new Error("--workspace must be a non-empty directory path");
        }
        break;
      }
      case "--app": {
        appPath = readValue();
        break;
      }
      case "--timeout-ms": {
        timeoutMs = parsePositiveInt(readValue(), "--timeout-ms");
        break;
      }
      case "--max-output-bytes": {
        maxOutputBytes = parsePositiveInt(readValue(), "--max-output-bytes", 128);
        break;
      }
      default: {
        throw new Error(`Unknown option: ${flag}`);
      }
    }
  }

  return { workspace, appPath, timeoutMs, maxOutputBytes };
}

function parsePositiveInt(raw: string, name: string, minimum = 1): number {
  const parsed = Number.parseInt(raw, 10);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}; received ${JSON.stringify(raw)}`);
  }
  return parsed;
}

/**
 * Create a configured Ship operation-kernel MCP server exposing exactly the
 * five ADR-0020 inspection tools.
 */
export function createShipMcpServer(options: CreateShipMcpServerOptions = {}): McpServer {
  const config: WorkspaceConfig = {
    workspace: options.workspace ?? process.cwd(),
    appPath: options.appPath ?? "ship.config.ts",
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
  };

  const server = new McpServer(
    {
      name: "@sixthsummit/ship-mcp-server",
      version: options.version ?? "0.1.0",
    },
    { capabilities: { tools: {} } },
  );

  server.registerTool(
    "check_app",
    {
      title: "Check application graph",
      description:
        "Compile and validate the configured Ship application entry point, returning actual compiler errors and warnings.",
      inputSchema: checkAppInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (_args, ctx) => {
      const response = await runInspectionWorker(
        { action: "check_app" },
        { ...config, signal: ctx.mcpReq.signal },
      );
      return formatBoundedToolResult(response, config.maxOutputBytes);
    },
  );

  server.registerTool(
    "list_operations",
    {
      title: "List operations",
      description:
        "List bounded, filterable operation summaries (including non-HTTP and inbound webhook operations) from the compiled graph.",
      inputSchema: listOperationsInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      const response = await runInspectionWorker(
        { action: "list_operations", args },
        { ...config, signal: ctx.mcpReq.signal },
      );
      return formatBoundedToolResult(response, config.maxOutputBytes);
    },
  );

  server.registerTool(
    "inspect_node",
    {
      title: "Inspect graph node",
      description:
        "Inspect an app, module, operation, provider, channel, or job node, including projected contract schemas and explicit exclusions.",
      inputSchema: inspectNodeInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      const response = await runInspectionWorker(
        { action: "inspect_node", args },
        { ...config, signal: ctx.mcpReq.signal },
      );
      return formatBoundedToolResult(response, config.maxOutputBytes);
    },
  );

  server.registerTool(
    "affected",
    {
      title: "Declared impact",
      description:
        "Return declared downstream graph impact using CLI affected semantics, listing relationships followed and explicit limitations.",
      inputSchema: affectedInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      const response = await runInspectionWorker(
        { action: "affected", args },
        { ...config, signal: ctx.mcpReq.signal },
      );
      return formatBoundedToolResult(response, config.maxOutputBytes);
    },
  );

  server.registerTool(
    "get_contract",
    {
      title: "Get client contract",
      description:
        "Return a bounded, optionally filtered client contract projection and complete-contract fingerprint without writing generated files.",
      inputSchema: getContractInputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args, ctx) => {
      const response = await runInspectionWorker(
        { action: "get_contract", args },
        { ...config, signal: ctx.mcpReq.signal },
      );
      return formatBoundedToolResult(response, config.maxOutputBytes);
    },
  );

  return server;
}

import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  formatBoundedToolResult,
  resolveWorkspaceConfig,
} from "./runner.js";
import { parseCliConfig } from "./server.js";
import { handleWorkerRequest } from "./worker.js";

const sourceDir = dirname(fileURLToPath(import.meta.url));
const packageNodeModules = resolve(sourceDir, "../node_modules");

describe("mcp-server config and worker unit tests", () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(resolve(tmpdir(), "ship-mcp-unit-"));
    await symlink(packageNodeModules, resolve(workspace, "node_modules"), "dir");
    await writeFile(
      resolve(workspace, "ship.config.ts"),
      `import { defineApp, defineModule, defineOperation, publicAccess } from "@sixthsummit/ship-core";
import { http } from "@sixthsummit/ship-hono";
import { z } from "zod";
const ping = defineOperation({
  id: "sys.ping",
  transport: http.get("/ping"),
  input: {},
  output: { 200: z.object({ ok: z.literal(true) }) },
  successStatus: 200,
  errors: [],
  access: publicAccess(),
  transaction: "none",
  dependencies: {},
  handler: async () => ({ ok: true as const }),
});
export const app = defineApp({
  id: "unit-mcp-app",
  modules: [defineModule({ id: "sys", operations: [ping], providers: [], imports: [], exports: [] })],
});
`,
    );
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("parses CLI flags and environment variables", () => {
    expect(parseCliConfig([], {})).toMatchObject({
      appPath: "ship.config.ts",
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
    });
    expect(
      parseCliConfig(
        [
          "--workspace",
          "/tmp/ws",
          "--app=custom.config.ts",
          "--timeout-ms",
          "5000",
          "--max-output-bytes=2048",
        ],
        {},
      ),
    ).toEqual({
      workspace: "/tmp/ws",
      appPath: "custom.config.ts",
      timeoutMs: 5000,
      maxOutputBytes: 2048,
    });
    expect(
      parseCliConfig([], {
        SHIP_MCP_WORKSPACE: "/tmp/env",
        SHIP_MCP_APP: "env.config.ts",
        SHIP_MCP_TIMEOUT_MS: "4000",
        SHIP_MCP_MAX_OUTPUT_BYTES: "4096",
      }),
    ).toEqual({
      workspace: "/tmp/env",
      appPath: "env.config.ts",
      timeoutMs: 4000,
      maxOutputBytes: 4096,
    });
    expect(() => parseCliConfig(["--unknown"], {})).toThrow(/Unknown option/);
    expect(() => parseCliConfig(["--workspace"], {})).toThrow(/Missing value/);
    expect(() => parseCliConfig(["--workspace", ""], {})).toThrow(/non-empty/);
    expect(() => parseCliConfig([], { SHIP_MCP_WORKSPACE: "  " })).toThrow(/non-empty/);
    expect(() => parseCliConfig(["--timeout-ms", "0"], {})).toThrow(/integer >= 1/);
  });

  it("validates workspace existence, entry containment, and numeric bounds", async () => {
    const valid = resolveWorkspaceConfig({
      workspace,
      appPath: "ship.config.ts",
      timeoutMs: 5000,
      maxOutputBytes: 4096,
    });
    expect(valid.ok).toBe(true);

    const missing = resolveWorkspaceConfig({ workspace: resolve(workspace, "missing") });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.error.code).toBe("SHIP_MCP_WORKSPACE_INVALID");

    const fileAsWorkspace = resolveWorkspaceConfig({
      workspace: resolve(workspace, "ship.config.ts"),
    });
    expect(fileAsWorkspace.ok).toBe(false);
    if (!fileAsWorkspace.ok)
      expect(fileAsWorkspace.error.error.code).toBe("SHIP_MCP_WORKSPACE_INVALID");

    const outside = resolveWorkspaceConfig({ workspace, appPath: "../outside.ts" });
    expect(outside.ok).toBe(false);
    if (!outside.ok) expect(outside.error.error.code).toBe("SHIP_MCP_ENTRY_OUTSIDE_WORKSPACE");

    const badTimeout = resolveWorkspaceConfig({ workspace, timeoutMs: -1 });
    expect(badTimeout.ok).toBe(false);
    if (!badTimeout.ok) expect(badTimeout.error.error.code).toBe("SHIP_MCP_CONFIG_INVALID");

    const badOutput = resolveWorkspaceConfig({ workspace, maxOutputBytes: 64 });
    expect(badOutput.ok).toBe(false);
    if (!badOutput.ok) expect(badOutput.error.error.code).toBe("SHIP_MCP_CONFIG_INVALID");
  });

  it("dispatches all 5 inspection actions and normalizes errors", async () => {
    const check = await handleWorkerRequest({
      action: "check_app",
      workspace,
      appPath: "ship.config.ts",
    });
    expect(check.ok).toBe(true);

    const list = await handleWorkerRequest({
      action: "list_operations",
      workspace,
      appPath: "ship.config.ts",
      args: { query: "ping", limit: 10, offset: 0 },
    });
    expect(list.ok).toBe(true);

    const node = await handleWorkerRequest({
      action: "inspect_node",
      workspace,
      appPath: "ship.config.ts",
      args: { kind: "operation", id: "sys.ping" },
    });
    expect(node.ok).toBe(true);

    const affected = await handleWorkerRequest({
      action: "affected",
      workspace,
      appPath: "ship.config.ts",
      args: { kind: "module", id: "sys" },
    });
    expect(affected.ok).toBe(true);

    const contract = await handleWorkerRequest({
      action: "get_contract",
      workspace,
      appPath: "ship.config.ts",
      args: { operationIds: ["sys.ping"] },
    });
    expect(contract.ok).toBe(true);

    const missing = await handleWorkerRequest({
      action: "inspect_node",
      workspace,
      appPath: "ship.config.ts",
      args: { kind: "operation", id: "sys.nope" },
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("SHIP_CLI_GRAPH_NODE_NOT_FOUND");

    const bounded = formatBoundedToolResult({ ok: true, data: { text: "x".repeat(500) } }, 128);
    expect(bounded.isError).toBe(true);
    expect(JSON.parse(bounded.content[0].text).error.code).toBe("SHIP_MCP_OUTPUT_LIMIT_EXCEEDED");
  });
});

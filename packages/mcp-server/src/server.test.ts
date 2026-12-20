import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const sourceDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(sourceDir, "..");
const packageNodeModules = resolve(packageDir, "node_modules");
const compiledBin = resolve(packageDir, "lib/bin.js");
const sourceBin = resolve(sourceDir, "bin.ts");

function serverLaunchArgs(workspace: string, extraArgs: readonly string[] = []): string[] {
  if (existsSync(compiledBin)) {
    return [compiledBin, "--workspace", workspace, ...extraArgs];
  }
  return ["--import", "tsx/esm", sourceBin, "--workspace", workspace, ...extraArgs];
}

async function connectClient(workspace: string, extraArgs: readonly string[] = []) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: serverLaunchArgs(workspace, extraArgs),
    cwd: packageDir,
    stderr: "pipe",
  });
  const client = new Client({ name: "ship-mcp-test-client", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

function parseTextJson(result: { content?: unknown[]; isError?: boolean }) {
  const first = result.content?.[0] as { type: string; text: string } | undefined;
  expect(first?.type).toBe("text");
  return JSON.parse(first?.text ?? "{}");
}

async function writeRichWorkspace(workspace: string, versionLabel = "v1"): Promise<void> {
  await symlink(packageNodeModules, resolve(workspace, "node_modules"), "dir").catch(
    () => undefined,
  );

  // 3-hop transitive chain: ship.config.ts -> module.ts -> operation.ts -> schema.ts
  await writeFile(
    resolve(workspace, "schema.ts"),
    `import { z } from "zod";
export const itemOutputSchema = z.object({
  id: z.string(),
  version: z.literal(${JSON.stringify(versionLabel)}),
});
`,
  );

  await writeFile(
    resolve(workspace, "operation.ts"),
    `import { cacheOperation } from "@sixthsummit/ship-cache";
import { defineOperation, publicAccess } from "@sixthsummit/ship-core";
import { http } from "@sixthsummit/ship-hono";
import { operationPublishes } from "@sixthsummit/ship-realtime";
import { z } from "zod";
import { itemOutputSchema } from "./schema.js";
export function buildOperations(clock: any, cacheToken: any, uow: any, activity: any) {
  const listItems = defineOperation({
    id: "items.list",
    transport: http.get("/items"),
    input: {},
    output: { 200: z.object({ items: z.array(itemOutputSchema) }) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "read",
    dependencies: { clock, cache: cacheToken, uow },
    extensions: cacheOperation({ cache: { scope: "public", ttlMs: 30_000, tags: ["items"] } }),
    handler: async () => ({ items: [] }),
  });
  const renameItem = defineOperation({
    id: "items.rename",
    transport: http.patch("/items/:id"),
    input: { params: z.object({ id: z.string() }), body: z.object({ name: z.string() }) },
    output: { 200: itemOutputSchema },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "write",
    dependencies: { cache: cacheToken, uow },
    extensions: cacheOperation({ invalidates: ["items"] }),
    handler: async ({ input }) => ({ id: input.params.id, version: ${JSON.stringify(versionLabel)} }),
  });
  const auditInternal = defineOperation({
    id: "items.audit",
    input: { body: z.object({ note: z.string() }) },
    output: { 200: z.object({ ok: z.literal(true) }) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: { activity: activity.publication },
    extensions: operationPublishes([activity]),
    handler: async () => ({ ok: true as const }),
  });
  const webhookBase = http.post("/webhooks/inbound");
  const inboundWebhook = defineOperation({
    id: "items.webhook",
    transport: {
      ...webhookBase,
      metadata: { ...webhookBase.metadata, webhook: { provider: "synthetic", signatureHeader: "x-sig" } },
    },
    input: {},
    output: { 200: z.object({ accepted: z.literal(true) }) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: async () => ({ accepted: true as const }),
  });
  return { listItems, renameItem, auditInternal, inboundWebhook };
}
`,
  );

  await writeFile(
    resolve(workspace, "module.ts"),
    `import { cacheBackendDependency, defineCacheInvalidationModule } from "@sixthsummit/ship-cache";
import { defineModule, defineProvider, dependency, unitOfWorkDependency, valueProvider } from "@sixthsummit/ship-core";
import { defineJob, jobBackendDependency, lockProviderDependency } from "@sixthsummit/ship-jobs";
import { channelPublisherProvider, defineChannel, moduleChannels } from "@sixthsummit/ship-realtime";
import { z } from "zod";
import { buildOperations } from "./operation.js";

console.log("noisy-import-must-not-break-stdio");

const clock = dependency("platform.clock");
const uow = unitOfWorkDependency("platform.uow");
const cacheToken = cacheBackendDependency("items.cache");
const activity = defineChannel({ id: "items.activity", scope: "actor", payload: z.object({ id: z.string() }) });
const syncJob = defineJob({
  id: "items.sync",
  input: z.object({}),
  trigger: { kind: "enqueue" },
  concurrency: { mode: "single-runner", reason: "fixture" },
  retry: { attempts: 1, backoff: { initialMs: 10 } },
  transaction: "none",
  dependencies: {},
  handler: async () => undefined,
});
const cacheBackend = {
  kind: "ship.cache-backend",
  id: "noop",
  get: async () => undefined,
  set: async () => undefined,
  delByTag: async () => 0,
  health: async () => ({ ok: true, adapter: "noop" }),
  close: async () => undefined,
};
const outboxBackend = {
  kind: "ship.outbox-backend",
  id: "noop",
  record: async () => ({ id: "evt-1" }),
  claim: async () => [],
  complete: async () => undefined,
  fail: async () => undefined,
  listDeadLettered: async () => [],
  replay: async () => undefined,
  cleanup: async () => ({ completedDeleted: 0, deadLetteredDeleted: 0 }),
};
const jobBackend = {
  kind: "ship.job-backend",
  adapter: "noop",
  concurrencyBudget: { maxInFlight: 1, maxQueueDepth: 1 },
  attach: () => undefined,
  enqueue: async () => ({ accepted: true, runId: "1", deduplicated: false }),
  schedule: async () => undefined,
  unschedule: async () => undefined,
  startWorkers: async () => 0,
  quit: async () => undefined,
  health: async () => ({ jobs: [] }),
  listFailed: async () => [],
  retry: async () => undefined,
  discard: async () => undefined,
  cleanup: async () => ({ completedDeleted: 0, deadLetteredDeleted: 0 }),
};
const lockBackend = {
  kind: "ship.lock-provider",
  acquire: async (jobId: string, key: string, ttlMs: number) => ({ jobId, key, token: "t", expiresAt: new Date(Date.now() + ttlMs) }),
  release: async () => undefined,
};
export const platformModule = defineModule({
  id: "platform",
  providers: [
    defineProvider({
      token: clock,
      dependencies: {},
      lifetime: "singleton",
      create: () => {
        throw new Error("provider create must never run during inspection");
      },
    }),
    valueProvider(uow, { kind: "ship.unit-of-work", id: "noop", run: async (_mode: string, work: any) => work({}) }),
    valueProvider(jobBackendDependency(), jobBackend),
    valueProvider(lockProviderDependency(), lockBackend),
  ],
  operations: [],
  imports: [],
  exports: [clock, uow, jobBackendDependency()],
});
export const cacheModule = defineCacheInvalidationModule({
  cache: cacheBackend,
  outbox: outboxBackend,
  backend: cacheToken,
});
const { listItems, renameItem, auditInternal, inboundWebhook } = buildOperations(clock, cacheToken, uow, activity);
export const itemsModule = defineModule({
  id: "items",
  imports: ["platform", "ship-cache"],
  operations: [listItems, renameItem, auditInternal, inboundWebhook, syncJob],
  providers: [
    channelPublisherProvider(activity, {
      kind: "ship.realtime-backend",
      id: "noop",
      publish: async () => undefined,
      health: async () => ({ ok: true, adapter: "noop" }),
      close: async () => undefined,
    }),
  ],
  exports: [],
  extensions: moduleChannels([activity]),
});
`,
  );

  await writeFile(
    resolve(workspace, "ship.config.ts"),
    `import { cacheExtension } from "@sixthsummit/ship-cache";
import { defineApp } from "@sixthsummit/ship-core";
import { jobsExtension } from "@sixthsummit/ship-jobs";
import { realtimeExtension } from "@sixthsummit/ship-realtime";
import { cacheModule, itemsModule, platformModule } from "./module.js";

export const app = defineApp({
  id: "mcp-rich-app",
  modules: [platformModule, cacheModule, itemsModule],
  extensions: [
    cacheExtension(),
    realtimeExtension(),
    jobsExtension({ workers: { mode: "worker", budget: 2 } }),
  ],
});
`,
  );
  void pathToFileURL;
}

describe("ship-mcp-server stdio integration", () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(resolve(tmpdir(), "ship-mcp-stdio-"));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("exposes exactly 5 read-only tools, inspects a rich graph without instantiating providers, and handles stdout noise", async () => {
    await writeRichWorkspace(workspace, "v1");
    const { client, transport } = await connectClient(workspace);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
        "affected",
        "check_app",
        "get_contract",
        "inspect_node",
        "list_operations",
      ]);
      for (const tool of listed.tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        const props = Object.keys((tool.inputSchema?.properties ?? {}) as Record<string, unknown>);
        expect(props.join(",")).not.toMatch(/path|file|command|url/iu);
      }

      const check = parseTextJson(await client.callTool({ name: "check_app", arguments: {} }));
      expect(check).toMatchObject({ ok: true, appId: "mcp-rich-app", errors: [] });
      expect(check.summary.jobs).toBe(1);
      expect(check.summary.channels).toBe(1);
      expect(
        check.warnings.some((w: { code: string }) => w.code === "SHIP_JOB_SINGLE_RUNNER_UNKEYED"),
      ).toBe(true);

      const ops = parseTextJson(
        await client.callTool({
          name: "list_operations",
          arguments: { moduleId: "items", transportKind: "none" },
        }),
      );
      expect(ops.operations.map((op: { id: string }) => op.id)).toEqual(["items.audit"]);

      const webhook = parseTextJson(
        await client.callTool({
          name: "inspect_node",
          arguments: { kind: "operation", id: "items.webhook" },
        }),
      );
      expect(webhook.contract).toMatchObject({ projected: false, excluded: true });

      const impact = parseTextJson(
        await client.callTool({
          name: "affected",
          arguments: { kind: "operation", id: "items.rename" },
        }),
      );
      expect(impact.affected.operations).toEqual(["items.list", "items.rename"]);
      expect(impact.limitations.length).toBeGreaterThan(0);

      const contract = parseTextJson(
        await client.callTool({ name: "get_contract", arguments: {} }),
      );
      expect(contract.complete).toBe(true);
      expect(contract.excludedOperations.map((item: { id: string }) => item.id)).toEqual([
        "items.webhook",
      ]);
    } finally {
      await transport.close();
    }
  });

  it("reflects edits to 3-hop transitive imports on the same stdio session", async () => {
    await writeRichWorkspace(workspace, "v1");
    const { client, transport } = await connectClient(workspace);
    try {
      const before = parseTextJson(
        await client.callTool({
          name: "get_contract",
          arguments: { operationIds: ["items.rename"] },
        }),
      );
      expect(before.contract.operations[0].success[0].jsonSchema.properties.version.const).toBe(
        "v1",
      );

      await writeFile(
        resolve(workspace, "schema.ts"),
        `import { z } from "zod";
export const itemOutputSchema = z.object({
  id: z.string(),
  version: z.literal("v2"),
});
`,
      );

      const after = parseTextJson(
        await client.callTool({
          name: "get_contract",
          arguments: { operationIds: ["items.rename"] },
        }),
      );
      expect(after.contract.operations[0].success[0].jsonSchema.properties.version.const).toBe(
        "v2",
      );
      expect(after.fingerprint).not.toBe(before.fingerprint);
    } finally {
      await transport.close();
    }
  });

  it("enforces output bounds, timeouts, cancellation, and structured errors", async () => {
    await writeRichWorkspace(workspace, "v1");
    const { client: boundedClient, transport: boundedTransport } = await connectClient(workspace, [
      "--max-output-bytes",
      "1200",
    ]);
    try {
      const tooBig = await boundedClient.callTool({ name: "get_contract", arguments: {} });
      expect(tooBig.isError).toBe(true);
      expect(parseTextJson(tooBig).error.code).toBe("SHIP_MCP_OUTPUT_LIMIT_EXCEEDED");

      const smallOps = await boundedClient.callTool({
        name: "list_operations",
        arguments: { moduleId: "items", limit: 1 },
      });
      expect(smallOps.isError).toBeUndefined();
      expect(parseTextJson(smallOps).truncated).toBe(true);
    } finally {
      await boundedTransport.close();
    }

    // Missing config
    const emptyWs = await mkdtemp(resolve(tmpdir(), "ship-mcp-empty-"));
    const { client: emptyClient, transport: emptyTransport } = await connectClient(emptyWs);
    try {
      const missing = await emptyClient.callTool({ name: "check_app", arguments: {} });
      expect(missing.isError).toBe(true);
      expect(parseTextJson(missing).error.code).toBe("SHIP_CLI_APP_NOT_FOUND");
    } finally {
      await emptyTransport.close();
      await rm(emptyWs, { recursive: true, force: true });
    }

    // Legacy compatibility app rejection
    const compatWs = await mkdtemp(resolve(tmpdir(), "ship-mcp-compat-"));
    await writeFile(
      resolve(compatWs, "ship.config.ts"),
      "export default { fetch: () => new Response(), routes: [] };\n",
    );
    const { client: compatClient, transport: compatTransport } = await connectClient(compatWs);
    try {
      const compat = await compatClient.callTool({ name: "check_app", arguments: {} });
      expect(compat.isError).toBe(true);
      expect(parseTextJson(compat).error.code).toBe("SHIP_CLI_UNSUPPORTED_ARCHITECTURE");
    } finally {
      await compatTransport.close();
      await rm(compatWs, { recursive: true, force: true });
    }

    // Hanging import: timeout + cancellation
    const hangWs = await mkdtemp(resolve(tmpdir(), "ship-mcp-hang-"));
    await writeFile(resolve(hangWs, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(
      resolve(hangWs, "ship.config.ts"),
      "await new Promise((resolve) => setTimeout(resolve, 60_000));\nexport const app = null;\n",
    );
    const { client: hangClient, transport: hangTransport } = await connectClient(hangWs, [
      "--timeout-ms",
      "300",
    ]);
    try {
      const timedOut = await hangClient.callTool({ name: "check_app", arguments: {} });
      expect(timedOut.isError).toBe(true);
      expect(parseTextJson(timedOut).error.code).toBe("SHIP_MCP_TIMEOUT");

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 80);
      await expect(
        hangClient.callTool({ name: "check_app", arguments: {} }, { signal: controller.signal }),
      ).rejects.toThrow();
    } finally {
      await hangTransport.close();
      await rm(hangWs, { recursive: true, force: true });
    }

    // Symlink escape and directory entry-point rejection
    const symlinkWs = await mkdtemp(resolve(tmpdir(), "ship-mcp-sym-"));
    const outsideDir = await mkdtemp(resolve(tmpdir(), "ship-mcp-outside-"));
    const outsideTarget = resolve(outsideDir, "outside.config.ts");
    await writeFile(outsideTarget, "export const app = null;\n");
    await symlink(outsideTarget, resolve(symlinkWs, "ship.config.ts"));
    const { client: symClient, transport: symTransport } = await connectClient(symlinkWs);
    const { client: dirClient, transport: dirTransport } = await connectClient(symlinkWs, [
      "--app",
      ".",
    ]);
    try {
      const escaped = await symClient.callTool({ name: "check_app", arguments: {} });
      expect(escaped.isError).toBe(true);
      expect(parseTextJson(escaped).error.code).toBe("SHIP_MCP_ENTRY_OUTSIDE_WORKSPACE");

      const dirEntry = await dirClient.callTool({ name: "check_app", arguments: {} });
      expect(dirEntry.isError).toBe(true);
      expect(parseTextJson(dirEntry).error.code).toBe("SHIP_MCP_CONFIG_INVALID");
    } finally {
      await symTransport.close();
      await dirTransport.close();
      await rm(symlinkWs, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cacheBackendDependency,
  cacheExtension,
  cacheOperation,
  defineCacheInvalidationModule,
} from "@sixthsummit/ship-cache";
import {
  defineApp,
  defineModule,
  defineOperation,
  defineProvider,
  dependency,
  permission,
  publicAccess,
  unitOfWorkDependency,
  valueProvider,
} from "@sixthsummit/ship-core";
import { http } from "@sixthsummit/ship-hono";
import {
  defineJob,
  jobBackendDependency,
  jobsExtension,
  lockProviderDependency,
} from "@sixthsummit/ship-jobs";
import {
  channelPublisherProvider,
  defineChannel,
  moduleChannels,
  operationPublishes,
  realtimeExtension,
} from "@sixthsummit/ship-realtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { affectedApplication, inspectApplication } from "./graph.js";
import {
  DEFAULT_INSPECTION_LIMIT,
  INSPECTION_SCHEMA_VERSION,
  inspectAffected,
  inspectCheckApp,
  inspectContract,
  inspectNode,
  listOperations,
  MAX_INSPECTION_LIMIT,
} from "./inspect.js";

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const graphFixtureDirectory = resolve(sourceDirectory, "__fixtures__/graph");
const graphFixtureApp = resolve(graphFixtureDirectory, "ship.config.ts");
const jobsFixtureApp = resolve(graphFixtureDirectory, "jobs.config.ts");
const invalidFixtureApp = resolve(graphFixtureDirectory, "invalid.config.ts");

function createRichApplication() {
  const clock = dependency("platform.clock");
  const uow = unitOfWorkDependency("platform.uow");
  const cacheToken = cacheBackendDependency("items.cache");
  const activity = defineChannel({
    id: "items.activity",
    scope: "actor",
    payload: z.object({ itemId: z.string() }),
  });
  const syncJob = defineJob({
    id: "items.sync",
    input: z.object({ batchId: z.string() }),
    trigger: { kind: "enqueue" },
    concurrency: { mode: "single-runner", key: (input) => input.batchId },
    retry: { attempts: 2, backoff: { initialMs: 50 } },
    transaction: "none",
    dependencies: {},
    handler: async () => undefined,
  });
  const realtimeBackend = {
    kind: "ship.realtime-backend",
    id: "noop",
    publish: async () => undefined,
    health: async () => ({ ok: true, adapter: "noop" }),
    close: async () => undefined,
  };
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
  const uowBackend = {
    kind: "ship.unit-of-work",
    id: "noop",
    run: async (_mode, work) => work({}),
  };
  const jobBackend = {
    kind: "ship.job-backend",
    adapter: "fixture",
    concurrencyBudget: { maxInFlight: 1, maxQueueDepth: 1 },
    attach: () => undefined,
    enqueue: async () => ({ accepted: true, runId: "fixture", deduplicated: false }),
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
    acquire: async (jobId, key, ttlMs) => ({
      jobId,
      key,
      token: "fixture",
      expiresAt: new Date(Date.now() + ttlMs),
    }),
    release: async () => undefined,
  };

  const platform = defineModule({
    id: "platform",
    providers: [
      defineProvider({
        token: clock,
        dependencies: {},
        lifetime: "singleton",
        create: () => {
          throw new Error("inspection must not instantiate providers");
        },
      }),
      valueProvider(jobBackendDependency(), jobBackend),
      valueProvider(lockProviderDependency(), lockBackend),
      valueProvider(uow, uowBackend),
    ],
    operations: [],
    imports: [],
    exports: [clock, jobBackendDependency(), uow],
  });

  const listItems = defineOperation({
    id: "items.list",
    transport: http.get("/items"),
    input: {},
    output: { 200: z.object({ ids: z.array(z.string()) }) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "read",
    dependencies: { clock, cache: cacheToken, uow },
    extensions: cacheOperation({
      cache: { scope: "public", ttlMs: 30_000, tags: ["items"] },
    }),
    handler: async () => ({ ids: [] }),
  });

  const renameItem = defineOperation({
    id: "items.rename",
    transport: http.patch("/items/:id"),
    input: { params: z.object({ id: z.string() }), body: z.object({ title: z.string() }) },
    output: { 200: z.object({ id: z.string(), title: z.string() }) },
    successStatus: 200,
    errors: [],
    access: permission("items:write"),
    transaction: "write",
    dependencies: { cache: cacheToken, uow },
    extensions: cacheOperation({ invalidates: ["items"] }),
    handler: async ({ input }) => ({ id: input.params.id, title: input.body.title }),
  });

  const internalAudit = defineOperation({
    id: "items.audit",
    input: { body: z.object({ note: z.string() }) },
    output: { 200: z.object({ accepted: z.literal(true) }) },
    successStatus: 200,
    errors: [],
    access: permission("items:audit"),
    transaction: "none",
    dependencies: { activity: activity.publication },
    extensions: operationPublishes([activity]),
    handler: async () => ({ accepted: true }),
  });

  const webhookBase = http.post("/webhooks/provider");
  const inboundWebhook = defineOperation({
    id: "items.webhook",
    transport: {
      ...webhookBase,
      metadata: {
        ...webhookBase.metadata,
        webhook: { provider: "synthetic", signatureHeader: "x-synthetic-signature" },
      },
    },
    input: {},
    output: { 200: z.object({ received: z.literal(true) }) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: async () => ({ received: true }),
  });

  const cacheModule = defineCacheInvalidationModule({
    cache: cacheBackend,
    outbox: outboxBackend,
    backend: cacheToken,
  });

  const itemsModule = defineModule({
    id: "items",
    imports: ["platform", "ship-cache"],
    operations: [listItems, renameItem, internalAudit, inboundWebhook, syncJob],
    providers: [channelPublisherProvider(activity, realtimeBackend)],
    exports: [],
    extensions: moduleChannels([activity]),
  });

  return defineApp({
    id: "inspect-rich-fixture",
    modules: [platform, cacheModule, itemsModule],
    extensions: [
      cacheExtension(),
      realtimeExtension(),
      jobsExtension({ workers: { mode: "worker", budget: 2 } }),
    ],
  });
}

describe("shared inspection core", () => {
  let temporaryDirectory;
  const fixedNow = () => new Date("2026-12-19T00:00:00.000Z");

  beforeEach(async () => {
    temporaryDirectory = await mkdtemp(resolve(tmpdir(), "ship-cli-inspect-test-"));
  });

  afterEach(async () => {
    await rm(temporaryDirectory, { force: true, recursive: true });
  });

  it("checks valid applications, preserves warnings, and rejects invalid or legacy configs", async () => {
    const valid = await inspectCheckApp({
      cwd: graphFixtureDirectory,
      appPath: jobsFixtureApp,
      now: fixedNow,
    });
    expect(valid).toMatchObject({
      schemaVersion: INSPECTION_SCHEMA_VERSION,
      ok: true,
      appId: "jobs-fixture",
      entryPoint: "jobs.config.ts",
      generatedAt: "2026-12-19T00:00:00.000Z",
      errors: [],
    });
    expect(valid.summary.jobs).toBeGreaterThan(0);

    await expect(inspectCheckApp({ appPath: invalidFixtureApp })).rejects.toMatchObject({
      exitCode: 1,
    });
    await expect(
      inspectCheckApp({ appPath: resolve(temporaryDirectory, "missing.ts") }),
    ).rejects.toMatchObject({
      exitCode: 2,
      diagnostics: [{ code: "SHIP_CLI_APP_NOT_FOUND" }],
    });

    const compatDefault = resolve(temporaryDirectory, "compat-default.mjs");
    const compatNamed = resolve(temporaryDirectory, "compat-named.mjs");
    await writeFile(compatDefault, "export default { fetch: () => new Response(), routes: [] };\n");
    await writeFile(
      compatNamed,
      "export const app = { get: () => app, fetch: () => new Response() };\n",
    );
    await expect(inspectCheckApp({ appPath: compatDefault })).rejects.toMatchObject({
      exitCode: 2,
      diagnostics: [{ code: "SHIP_CLI_UNSUPPORTED_ARCHITECTURE" }],
    });
    await expect(inspectCheckApp({ appPath: compatNamed })).rejects.toMatchObject({
      exitCode: 2,
      diagnostics: [{ code: "SHIP_CLI_UNSUPPORTED_ARCHITECTURE" }],
    });
  });

  it("filters and paginates operations including non-HTTP and webhook operations", async () => {
    const application = createRichApplication();
    const base = { application, cwd: graphFixtureDirectory, now: fixedNow };

    const all = await listOperations(base);
    expect(all.limit).toBe(DEFAULT_INSPECTION_LIMIT);
    expect(all.truncated).toBe(false);
    expect(all.nextOffset).toBeNull();
    expect(all.operations.map((op) => op.id)).toContain("items.audit");
    expect(all.operations.map((op) => op.id)).toContain("items.webhook");

    const nonHttp = await listOperations({ ...base, moduleId: "items", transportKind: "none" });
    expect(nonHttp.operations.map((op) => op.id)).toEqual(["items.audit"]);

    const jobs = await listOperations({ ...base, moduleId: "items", transportKind: "job" });
    expect(jobs.operations.map((op) => op.id)).toEqual(["items.sync"]);

    const webhook = await listOperations({ ...base, transportKind: "webhook" });
    expect(webhook.operations.map((op) => op.id)).toEqual(["items.webhook"]);
    expect(webhook.operations[0].transport.webhook).toBe(true);

    const byQuery = await listOperations({ ...base, query: "/items/:id" });
    expect(byQuery.operations.map((op) => op.id)).toEqual(["items.rename"]);

    const byAccess = await listOperations({ ...base, moduleId: "items", accessKind: "public" });
    expect(byAccess.operations.map((op) => op.id)).toEqual(["items.list", "items.webhook"]);

    const byTx = await listOperations({ ...base, moduleId: "items", transactionMode: "read" });
    expect(byTx.operations.map((op) => op.id)).toEqual(["items.list"]);

    const page1 = await listOperations({ ...base, moduleId: "items", limit: 2, offset: 0 });
    expect(page1.total).toBe(5);
    expect(page1.truncated).toBe(true);
    expect(page1.nextOffset).toBe(2);
    expect(page1.operations).toHaveLength(2);

    await expect(listOperations({ ...base, limit: 0 })).rejects.toMatchObject({
      diagnostics: [{ code: "SHIP_CLI_PAGINATION_INVALID" }],
    });
    await expect(
      listOperations({ ...base, limit: MAX_INSPECTION_LIMIT + 1 }),
    ).rejects.toMatchObject({
      diagnostics: [{ code: "SHIP_CLI_PAGINATION_INVALID" }],
    });
    await expect(listOperations({ ...base, offset: -1 })).rejects.toMatchObject({
      diagnostics: [{ code: "SHIP_CLI_PAGINATION_INVALID" }],
    });
  });

  it("inspects all 6 node kinds with projected schemas and explicit exclusions", async () => {
    const application = createRichApplication();
    const base = { application, cwd: graphFixtureDirectory, now: fixedNow };

    const appNode = await inspectNode("app", undefined, base);
    expect(appNode.permissions.length).toBeGreaterThan(0);

    const moduleNode = await inspectNode("module", "items", base);
    expect(moduleNode.permissions.some((item) => item.permission === "items:write")).toBe(true);

    const providerNode = await inspectNode("provider", "platform.clock", base);
    expect(providerNode.node.lifetime).toBe("singleton");

    const opNode = await inspectNode("operation", "items.rename", base);
    expect(opNode.contract.projected).toBe(true);
    expect(opNode.contract.excluded).toBe(false);
    expect(opNode.contract.input.body.jsonSchema.properties).toHaveProperty("title");

    const webhookNode = await inspectNode("operation", "items.webhook", base);
    expect(webhookNode.contract).toMatchObject({
      projected: false,
      excluded: true,
    });
    expect(webhookNode.contract.exclusionReason).toMatch(/webhook/iu);

    const channelNode = await inspectNode("channel", "items.activity", base);
    expect(channelNode.contract).toMatchObject({ projected: true, excluded: false });

    const jobNode = await inspectNode("job", "items.sync", base);
    expect(jobNode.id).toBe("items.sync");

    await expect(inspectNode("operation", "items.missing", base)).rejects.toMatchObject({
      exitCode: 2,
      diagnostics: [{ code: "SHIP_CLI_GRAPH_NODE_NOT_FOUND" }],
    });

    const cliOp = await inspectApplication("operation", "accounts.read", {
      appPath: graphFixtureApp,
    });
    const coreOp = await inspectNode("operation", "accounts.read", {
      cwd: graphFixtureDirectory,
      appPath: graphFixtureApp,
      now: fixedNow,
    });
    expect(coreOp.node).toEqual(cliOp.node);
  });

  it("matches CLI affectedApplication parity and reports followed edges and limitations", async () => {
    const cliModule = await affectedApplication("module", "platform", { appPath: graphFixtureApp });
    const coreModule = await inspectAffected("module", "platform", {
      cwd: graphFixtureDirectory,
      appPath: graphFixtureApp,
      now: fixedNow,
    });
    expect(coreModule.affected).toEqual(cliModule.affected);
    expect(coreModule.relationshipsFollowed).toContain("reverse module imports");
    expect(coreModule.limitations.length).toBeGreaterThan(0);

    const application = createRichApplication();
    const cacheImpact = await inspectAffected("operation", "items.rename", {
      application,
      now: fixedNow,
    });
    expect(cacheImpact.affected.operations).toEqual(["items.list", "items.rename"]);
  });

  it("projects complete, filtered, and paginated contracts without writing files", async () => {
    const application = createRichApplication();
    const base = { application, cwd: temporaryDirectory, now: fixedNow };

    const full = await inspectContract(base);
    expect(full.complete).toBe(true);
    expect(full.filtered).toBe(false);
    expect(full.fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(full.fingerprintScope).toBe("complete-contract");
    expect(full.excludedOperations).toEqual([expect.objectContaining({ id: "items.webhook" })]);

    const filtered = await inspectContract({ ...base, operationIds: ["items.list"] });
    expect(filtered.complete).toBe(false);
    expect(filtered.filtered).toBe(true);
    expect(filtered.fingerprint).toBe(full.fingerprint);
    expect(filtered.contract.operations.map((op) => op.id)).toEqual(["items.list"]);
    expect(filtered.excludedOperations).toEqual([]);

    const withWebhooks = await inspectContract({ ...base, includeWebhooks: true });
    expect(withWebhooks.excludedOperations).toEqual([]);
    expect(withWebhooks.contract.operations.map((op) => op.id)).toContain("items.webhook");

    const paged = await inspectContract({ ...base, limit: 1, offset: 0 });
    expect(paged.complete).toBe(false);
    expect(paged.truncated).toBe(true);
    expect(paged.nextOffset).toBe(1);

    await expect(inspectContract({ ...base, moduleId: "missing" })).rejects.toMatchObject({
      diagnostics: [{ code: "SHIP_CLI_GRAPH_NODE_NOT_FOUND" }],
    });
    await expect(
      inspectContract({ ...base, operationIds: ["items.missing"] }),
    ).rejects.toMatchObject({
      diagnostics: [{ code: "SHIP_CLI_GRAPH_NODE_NOT_FOUND" }],
    });
  });
});

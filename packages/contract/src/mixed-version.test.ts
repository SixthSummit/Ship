import {
  defineApp,
  defineModule,
  defineOperation,
  operationError,
  operationFailure,
  publicAccess,
} from "@sixthsummit/ship-core";
import { createHonoAdapter, http } from "@sixthsummit/ship-hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ApplicationContractOf } from "./application.js";
import { createHttpOperationClient } from "./client.js";
import { checkContractCompatibility } from "./compatibility.js";
import { projectClientContract } from "./project.js";

const v1MissingAccount = operationError({
  code: "ACCOUNT_NOT_FOUND",
  status: 404,
  message: "Account not found",
  details: z.object({ accountId: z.string() }),
});

const v1RateLimited = operationError({
  code: "BUG_REPORT_RATE_LIMITED",
  status: 429,
  message: "Too many reports",
  headers: ["Retry-After"] as const,
});

function createV1App() {
  const getAccount = defineOperation({
    id: "accounts.get",
    transport: http.get("/accounts/:accountId"),
    input: { params: z.object({ accountId: z.string() }) },
    output: {
      200: z.object({
        id: z.string(),
        ownerId: z.string().nullable(),
        profile: z.object({ name: z.string() }),
      }),
    },
    successStatus: 200,
    errors: [v1MissingAccount],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: ({ input }) => {
      if (input.params.accountId === "missing") {
        throw operationFailure(v1MissingAccount, { details: { accountId: "missing" } });
      }
      return {
        id: input.params.accountId,
        ownerId: "owner-1",
        profile: { name: "Ada" },
      };
    },
  });

  const createAccount = defineOperation({
    id: "accounts.create",
    transport: http.post("/accounts"),
    input: { body: z.object({ name: z.string().min(1) }) },
    output: { 201: z.object({ id: z.string(), name: z.string() }) },
    successStatus: 201,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: ({ input }) => ({ id: "acct-1", name: input.body.name }),
  });

  const listAccounts = defineOperation({
    id: "accounts.list",
    transport: http.get("/accounts"),
    input: {},
    output: { 200: z.array(z.object({ id: z.string(), name: z.string() })) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: () => [{ id: "acct-1", name: "Ada" }],
  });

  const deleteAccount = defineOperation({
    id: "accounts.delete",
    transport: http.delete("/accounts/:accountId"),
    input: { params: z.object({ accountId: z.string() }) },
    output: { 204: z.undefined() },
    successStatus: 204,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: () => undefined,
  });

  const reportBug = defineOperation({
    id: "bugs.report",
    transport: http.post("/bugs"),
    input: {},
    output: { 201: z.object({ accepted: z.literal(true) }) },
    successStatus: 201,
    errors: [v1RateLimited],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: () => {
      throw operationFailure(v1RateLimited, { headers: { "Retry-After": "30" } });
    },
  });

  const tickStream = defineOperation({
    id: "clock.ticks",
    transport: http.post("/clock/ticks", {
      response: {
        mode: "stream",
        framing: "sse",
        frame: z.object({ tick: z.number().int() }),
        heartbeatMs: 1000,
        maxDurationMs: 5000,
        maxFrames: 10,
      },
    }),
    input: { body: z.object({ count: z.number().int().min(1) }) },
    output: { 200: z.object({ total: z.number().int() }) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: async ({ input, stream }) => {
      for (let tick = 1; tick <= input.body.count; tick += 1) {
        await stream.emit({ tick });
      }
      return { total: input.body.count };
    },
  });

  return defineApp({
    id: "staggered-fixture",
    modules: [
      defineModule({
        id: "accounts",
        operations: [getAccount, createAccount, listAccounts, deleteAccount],
        providers: [],
        imports: [],
        exports: [],
      }),
      defineModule({
        id: "bugs",
        operations: [reportBug],
        providers: [],
        imports: [],
        exports: [],
      }),
      defineModule({
        id: "clock",
        operations: [tickStream],
        providers: [],
        imports: [],
        exports: [],
      }),
    ],
  });
}

function createV2AdditiveApp() {
  const missingAccount = operationError({
    code: "ACCOUNT_NOT_FOUND",
    status: 404,
    message: "Account not found",
    details: z.object({ accountId: z.string(), supportHint: z.string() }),
  });
  const rateLimited = operationError({
    code: "BUG_REPORT_RATE_LIMITED",
    status: 429,
    message: "Too many reports",
    headers: ["Retry-After", "X-Rate-Scope"] as const,
  });

  const getAccount = defineOperation({
    id: "accounts.get",
    transport: http.get("/accounts/:accountId"),
    input: {
      params: z.object({ accountId: z.string() }),
      query: z.object({
        includeAudit: z.coerce.boolean().optional(),
        format: z.enum(["compact", "full"]).default("compact"),
      }),
    },
    output: {
      200: z.object({
        id: z.string(),
        ownerId: z.string().nullable(),
        tier: z.string(),
        profile: z.object({ name: z.string(), avatarUrl: z.string().nullable() }),
      }),
    },
    successStatus: 200,
    errors: [missingAccount],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: ({ input }) => {
      if (input.params.accountId === "missing") {
        throw operationFailure(missingAccount, {
          details: { accountId: "missing", supportHint: "verify-id" },
        });
      }
      return {
        id: input.params.accountId,
        ownerId: "owner-1",
        tier: "standard",
        profile: { name: "Ada", avatarUrl: null },
      };
    },
  });

  const createAccount = defineOperation({
    id: "accounts.create",
    transport: http.post("/accounts"),
    input: {
      body: z.object({
        name: z.string().min(1),
        tags: z.array(z.string()).optional(),
        role: z.enum(["member", "admin"]).default("member"),
      }),
    },
    output: { 201: z.object({ id: z.string(), name: z.string(), role: z.string() }) },
    successStatus: 201,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: ({ input }) => ({ id: "acct-2", name: input.body.name, role: input.body.role }),
  });

  const listAccounts = defineOperation({
    id: "accounts.list",
    transport: http.get("/accounts"),
    input: { query: z.object({ cursor: z.string().optional() }) },
    output: { 200: z.array(z.object({ id: z.string(), name: z.string(), active: z.boolean() })) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: () => [{ id: "acct-2", name: "Ada", active: true }],
  });

  const deleteAccount = defineOperation({
    id: "accounts.delete",
    transport: http.delete("/accounts/:accountId"),
    input: {
      params: z.object({ accountId: z.string() }),
      headers: z.object({ "x-reason": z.string().optional() }),
    },
    output: { 204: z.undefined() },
    successStatus: 204,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: () => undefined,
  });

  const archiveAccount = defineOperation({
    id: "accounts.archive",
    transport: http.post("/accounts/:accountId/archive"),
    input: { params: z.object({ accountId: z.string() }) },
    output: { 200: z.object({ archived: z.literal(true) }) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: () => ({ archived: true as const }),
  });

  const listAudit = defineOperation({
    id: "audit.list",
    transport: http.get("/audit"),
    input: {},
    output: { 200: z.array(z.object({ id: z.string() })) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: () => [],
  });

  const reportBug = defineOperation({
    id: "bugs.report",
    transport: http.post("/bugs"),
    input: {},
    output: { 201: z.object({ accepted: z.literal(true) }) },
    successStatus: 201,
    errors: [rateLimited],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: () => {
      throw operationFailure(rateLimited, {
        headers: { "Retry-After": "30", "X-Rate-Scope": "ip" },
      });
    },
  });

  const tickStream = defineOperation({
    id: "clock.ticks",
    transport: http.post("/clock/ticks", {
      response: {
        mode: "stream",
        framing: "sse",
        frame: z.object({ tick: z.number().int(), label: z.string() }),
        heartbeatMs: 1000,
        maxDurationMs: 10000,
        maxFrames: 20,
      },
    }),
    input: { body: z.object({ count: z.number().int().min(1), tag: z.string().optional() }) },
    output: { 200: z.object({ total: z.number().int(), completed: z.boolean() }) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: async ({ input, stream }) => {
      for (let tick = 1; tick <= input.body.count; tick += 1) {
        await stream.emit({ tick, label: "v2" });
      }
      return { total: input.body.count, completed: true };
    },
  });

  return defineApp({
    id: "staggered-fixture",
    modules: [
      defineModule({
        id: "accounts",
        operations: [getAccount, createAccount, listAccounts, deleteAccount, archiveAccount],
        providers: [],
        imports: [],
        exports: [],
      }),
      defineModule({
        id: "audit",
        operations: [listAudit],
        providers: [],
        imports: [],
        exports: [],
      }),
      defineModule({
        id: "bugs",
        operations: [reportBug],
        providers: [],
        imports: [],
        exports: [],
      }),
      defineModule({
        id: "clock",
        operations: [tickStream],
        providers: [],
        imports: [],
        exports: [],
      }),
    ],
  });
}

describe("mixed-version HTTP client and server compatibility", () => {
  it("runs a frozen v1 client cleanly against a newer additive v2 Hono server", async () => {
    const v1App = createV1App();
    const v2App = createV2AdditiveApp();
    const v1Contract = projectClientContract(v1App);
    const v2Contract = projectClientContract(v2App);

    const compat = checkContractCompatibility(v1Contract, v2Contract);
    expect(compat.compatible).toBe(true);
    expect(compat.breaking).toEqual([]);
    expect(compat.summary.operationsAdded).toBe(2);

    const v2Adapter = createHonoAdapter(v2App, { generateRequestId: () => "v2-req" });
    const v1Client = createHttpOperationClient<ApplicationContractOf<typeof v1App>>(v1Contract, {
      baseUrl: "https://api.example.test",
      fetch: (input, init) => v2Adapter.fetch(new Request(input, init)),
    });

    const read = await v1Client.call("accounts.get", { params: { accountId: "acct-2" } });
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.data.id).toBe("acct-2");
      expect(read.data.ownerId).toBe("owner-1");
      expect(read.data.profile.name).toBe("Ada");
    }

    const missing = await v1Client.call("accounts.get", { params: { accountId: "missing" } });
    expect(missing.ok).toBe(false);
    if (!missing.ok && missing.error.code === "ACCOUNT_NOT_FOUND") {
      expect(missing.error.details?.accountId).toBe("missing");
    }

    const created = await v1Client.call("accounts.create", { body: { name: "Grace" } });
    expect(created).toMatchObject({ ok: true, status: 201, data: { id: "acct-2", name: "Grace" } });

    const invalid = await v1Client.call("accounts.create", { body: { name: "" } });
    expect(invalid).toMatchObject({ ok: false, status: 400, error: { code: "VALIDATION_ERROR" } });

    const listed = await v1Client.call("accounts.list", {});
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.data[0]?.id).toBe("acct-2");
      expect(listed.data[0]?.name).toBe("Ada");
    }

    const deleted = await v1Client.call("accounts.delete", { params: { accountId: "acct-2" } });
    expect(deleted).toMatchObject({ ok: true, status: 204, data: undefined });

    const limited = await v1Client.call("bugs.report", {});
    expect(limited).toMatchObject({
      ok: false,
      status: 429,
      metadata: { retryAfter: "30" },
    });

    const stream = v1Client.call("clock.ticks", { body: { count: 2 } });
    const ticks: number[] = [];
    for await (const frame of stream.frames) {
      ticks.push(frame.tick);
    }
    const terminal = await stream.terminal;
    expect(ticks).toEqual([1, 2]);
    expect(terminal).toMatchObject({ total: 2 });
  });

  it("fails loudly on breaking v2 changes statically and at runtime where wire-observable", async () => {
    const v1App = createV1App();
    const v1Contract = projectClientContract(v1App);

    const lockedError = operationError({
      code: "ACCOUNT_LOCKED",
      status: 409,
      message: "Account locked",
    });

    const breakingCases: readonly {
      readonly name: string;
      readonly expectedCode: string;
      readonly app: ReturnType<typeof defineApp>;
      readonly assertRuntime?: (
        client: ReturnType<typeof createHttpOperationClient<ApplicationContractOf<typeof v1App>>>,
      ) => Promise<void>;
    }[] = [
      {
        name: "removed operation",
        expectedCode: "SHIP_COMPAT_OPERATION_REMOVED",
        app: defineApp({ id: "staggered-fixture", modules: [] }),
        assertRuntime: async (client) => {
          await expect(
            client.call("accounts.get", { params: { accountId: "1" } }),
          ).rejects.toMatchObject({ code: "SHIP_CLIENT_RESPONSE_INVALID" });
        },
      },
      {
        name: "changed path",
        expectedCode: "SHIP_COMPAT_TRANSPORT_CHANGED",
        app: defineApp({
          id: "staggered-fixture",
          modules: [
            defineModule({
              id: "accounts",
              operations: [
                defineOperation({
                  id: "accounts.get",
                  transport: http.get("/v2/accounts/:accountId"),
                  input: { params: z.object({ accountId: z.string() }) },
                  output: {
                    200: z.object({
                      id: z.string(),
                      ownerId: z.string().nullable(),
                      profile: z.object({ name: z.string() }),
                    }),
                  },
                  successStatus: 200,
                  errors: [v1MissingAccount],
                  access: publicAccess(),
                  transaction: "none",
                  dependencies: {},
                  handler: ({ input }) => ({
                    id: input.params.accountId,
                    ownerId: null,
                    profile: { name: "Ada" },
                  }),
                }),
              ],
              providers: [],
              imports: [],
              exports: [],
            }),
          ],
        }),
        assertRuntime: async (client) => {
          await expect(
            client.call("accounts.get", { params: { accountId: "1" } }),
          ).rejects.toMatchObject({ code: "SHIP_CLIENT_RESPONSE_INVALID" });
        },
      },
      {
        name: "added required body field",
        expectedCode: "SHIP_COMPAT_INPUT_REQUIRED_FIELD_ADDED",
        app: defineApp({
          id: "staggered-fixture",
          modules: [
            defineModule({
              id: "accounts",
              operations: [
                defineOperation({
                  id: "accounts.create",
                  transport: http.post("/accounts"),
                  input: {
                    body: z.object({ name: z.string().min(1), tenantId: z.string().min(1) }),
                  },
                  output: { 201: z.object({ id: z.string(), name: z.string() }) },
                  successStatus: 201,
                  errors: [],
                  access: publicAccess(),
                  transaction: "none",
                  dependencies: {},
                  handler: ({ input }) => ({ id: "1", name: input.body.name }),
                }),
              ],
              providers: [],
              imports: [],
              exports: [],
            }),
          ],
        }),
        assertRuntime: async (client) => {
          await expect(
            client.call("accounts.create", { body: { name: "Ada" } }),
          ).resolves.toMatchObject({
            ok: false,
            status: 400,
            error: { code: "VALIDATION_ERROR" },
          });
        },
      },
      {
        name: "changed success status",
        expectedCode: "SHIP_COMPAT_SUCCESS_STATUS_ADDED",
        app: defineApp({
          id: "staggered-fixture",
          modules: [
            defineModule({
              id: "accounts",
              operations: [
                defineOperation({
                  id: "accounts.get",
                  transport: http.get("/accounts/:accountId"),
                  input: { params: z.object({ accountId: z.string() }) },
                  output: {
                    201: z.object({
                      id: z.string(),
                      ownerId: z.string().nullable(),
                      profile: z.object({ name: z.string() }),
                    }),
                  },
                  successStatus: 201,
                  errors: [v1MissingAccount],
                  access: publicAccess(),
                  transaction: "none",
                  dependencies: {},
                  handler: ({ input }) => ({
                    id: input.params.accountId,
                    ownerId: null,
                    profile: { name: "Ada" },
                  }),
                }),
              ],
              providers: [],
              imports: [],
              exports: [],
            }),
          ],
        }),
        assertRuntime: async (client) => {
          await expect(
            client.call("accounts.get", { params: { accountId: "1" } }),
          ).rejects.toMatchObject({ code: "SHIP_CLIENT_RESPONSE_INVALID" });
        },
      },
      {
        name: "added undeclared error code",
        expectedCode: "SHIP_COMPAT_ERROR_ADDED",
        app: defineApp({
          id: "staggered-fixture",
          modules: [
            defineModule({
              id: "accounts",
              operations: [
                defineOperation({
                  id: "accounts.get",
                  transport: http.get("/accounts/:accountId"),
                  input: { params: z.object({ accountId: z.string() }) },
                  output: {
                    200: z.object({
                      id: z.string(),
                      ownerId: z.string().nullable(),
                      profile: z.object({ name: z.string() }),
                    }),
                  },
                  successStatus: 200,
                  errors: [v1MissingAccount, lockedError],
                  access: publicAccess(),
                  transaction: "none",
                  dependencies: {},
                  handler: () => {
                    throw operationFailure(lockedError);
                  },
                }),
              ],
              providers: [],
              imports: [],
              exports: [],
            }),
          ],
        }),
        assertRuntime: async (client) => {
          await expect(
            client.call("accounts.get", { params: { accountId: "1" } }),
          ).rejects.toMatchObject({ code: "SHIP_CLIENT_RESPONSE_INVALID" });
        },
      },
      {
        name: "removed declared failure header",
        expectedCode: "SHIP_COMPAT_ERROR_HEADER_REMOVED",
        app: defineApp({
          id: "staggered-fixture",
          modules: [
            defineModule({
              id: "bugs",
              operations: [
                defineOperation({
                  id: "bugs.report",
                  transport: http.post("/bugs"),
                  input: {},
                  output: { 201: z.object({ accepted: z.literal(true) }) },
                  successStatus: 201,
                  errors: [
                    operationError({
                      code: "BUG_REPORT_RATE_LIMITED",
                      status: 429,
                      message: "Too many reports",
                    }),
                  ],
                  access: publicAccess(),
                  transaction: "none",
                  dependencies: {},
                  handler: () => {
                    throw operationFailure(
                      operationError({
                        code: "BUG_REPORT_RATE_LIMITED",
                        status: 429,
                        message: "Too many reports",
                      }),
                    );
                  },
                }),
              ],
              providers: [],
              imports: [],
              exports: [],
            }),
          ],
        }),
        assertRuntime: async (client) => {
          await expect(client.call("bugs.report", {})).rejects.toMatchObject({
            code: "SHIP_CLIENT_RESPONSE_INVALID",
          });
        },
      },
      {
        // Silent JSON-field breaks are caught statically by checkContractCompatibility
        // because JSON HTTP clients do not re-validate output bodies with Zod.
        name: "removed output field",
        expectedCode: "SHIP_COMPAT_OUTPUT_FIELD_REMOVED",
        app: defineApp({
          id: "staggered-fixture",
          modules: [
            defineModule({
              id: "accounts",
              operations: [
                defineOperation({
                  id: "accounts.get",
                  transport: http.get("/accounts/:accountId"),
                  input: { params: z.object({ accountId: z.string() }) },
                  output: {
                    200: z.object({ id: z.string(), profile: z.object({ name: z.string() }) }),
                  },
                  successStatus: 200,
                  errors: [v1MissingAccount],
                  access: publicAccess(),
                  transaction: "none",
                  dependencies: {},
                  handler: ({ input }) => ({
                    id: input.params.accountId,
                    profile: { name: "Ada" },
                  }),
                }),
              ],
              providers: [],
              imports: [],
              exports: [],
            }),
          ],
        }),
      },
      {
        name: "incompatible output field type",
        expectedCode: "SHIP_COMPAT_OUTPUT_SCHEMA_INCOMPATIBLE",
        app: defineApp({
          id: "staggered-fixture",
          modules: [
            defineModule({
              id: "accounts",
              operations: [
                defineOperation({
                  id: "accounts.get",
                  transport: http.get("/accounts/:accountId"),
                  input: { params: z.object({ accountId: z.string() }) },
                  output: {
                    200: z.object({
                      id: z.number(),
                      ownerId: z.string().nullable(),
                      profile: z.object({ name: z.string() }),
                    }),
                  },
                  successStatus: 200,
                  errors: [v1MissingAccount],
                  access: publicAccess(),
                  transaction: "none",
                  dependencies: {},
                  handler: () => ({ id: 42, ownerId: null, profile: { name: "Ada" } }),
                }),
              ],
              providers: [],
              imports: [],
              exports: [],
            }),
          ],
        }),
      },
    ];

    for (const testCase of breakingCases) {
      const candidateContract = projectClientContract(testCase.app);
      const report = checkContractCompatibility(v1Contract, candidateContract);
      expect(report.compatible, testCase.name).toBe(false);
      expect(
        report.breaking.map((change) => change.code),
        testCase.name,
      ).toContain(testCase.expectedCode);

      if (testCase.assertRuntime) {
        const adapter = createHonoAdapter(testCase.app, {
          generateRequestId: () => "breaking-req",
        });
        const client = createHttpOperationClient<ApplicationContractOf<typeof v1App>>(v1Contract, {
          baseUrl: "https://api.example.test",
          fetch: (input, init) => adapter.fetch(new Request(input, init)),
        });
        await testCase.assertRuntime(client);
      }
    }
  });
});

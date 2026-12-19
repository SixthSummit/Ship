import { describe, expect, it } from "vitest";
import { z } from "zod";
import { publicAccess } from "./access.js";
import {
  ApplicationCompilationError,
  type ApplicationDiagnostic,
  defineApp,
} from "./application.js";
import {
  dependency,
  extensionDependency,
  type UnitOfWork,
  unitOfWorkDependency,
} from "./dependency.js";
import { createExecutor, OperationExecutionError } from "./executor.js";
import {
  cloneExtensionJsonValue,
  defineExtension,
  InvalidExtensionDefinitionError,
  isExtensionDeclarations,
  isKernelExtension,
} from "./extension.js";
import { defineModule, InvalidModuleDefinitionError } from "./module.js";
import { defineOperation, InvalidOperationDefinitionError } from "./operation.js";
import { operationError, operationFailure } from "./operation-error.js";
import { defineProvider, valueProvider } from "./provider.js";

const quotaExceeded = operationError({
  code: "QUOTA_EXCEEDED",
  status: 429,
  message: "Quota exceeded",
});

const conflictError = operationError({
  code: "ITEM_CONFLICT",
  status: 409,
  message: "Conflict",
});

interface TestScope {
  readonly id: number;
  readonly writes: string[];
}

function compileErrors(run: () => unknown): readonly ApplicationDiagnostic[] {
  try {
    run();
  } catch (error) {
    if (error instanceof ApplicationCompilationError) return error.diagnostics;
    throw error;
  }
  throw new Error("expected ApplicationCompilationError");
}

function createFakeUnitOfWork(
  id: string,
  options: { readonly failAttempts?: number; readonly commitLog?: string[] } = {},
): UnitOfWork<TestScope> {
  let nextScopeId = 1;
  let attempts = 0;
  return {
    kind: "ship.unit-of-work",
    id,
    classifyFailure: (error) => {
      if (error instanceof Error && error.message.includes("40001")) return "serialization";
      return undefined;
    },
    run: async (_mode, work) => {
      attempts += 1;
      const scope: TestScope = { id: nextScopeId++, writes: [] };
      const result = await work(scope);
      if (options.failAttempts !== undefined && attempts <= options.failAttempts) {
        throw new Error("serialization failure 40001");
      }
      options.commitLog?.push(...scope.writes);
      return result;
    },
  };
}

describe("defineExtension", () => {
  it("validates definitions and builds frozen helpers", () => {
    const ext = defineExtension<
      "acme.audit",
      { readonly entries: string[] },
      { readonly enabled: boolean },
      { readonly event: string }
    >({
      id: "acme.audit",
      collect: () => ({ entries: [] }),
    });

    expect(Object.isFrozen(ext)).toBe(true);
    expect(isKernelExtension(ext)).toBe(true);
    expect(ext.module({ enabled: true })).toEqual({ "acme.audit": { enabled: true } });
    expect(ext.operation({ event: "item.created" })).toEqual({
      "acme.audit": { event: "item.created" },
    });
    expect(isKernelExtension({ kind: "ship.extension", id: "BadId" })).toBe(false);
    expect(isKernelExtension({ kind: "ship.extension", id: "acme.audit", collect: "nope" })).toBe(
      false,
    );
    expect(isKernelExtension(null)).toBe(false);

    expect(() => defineExtension(null as never)).toThrow(InvalidExtensionDefinitionError);
    expect(() => defineExtension({ id: "BadId" })).toThrow(InvalidExtensionDefinitionError);
    expect(() => defineExtension({ id: "acme.audit", wrapExecution: 123 as never })).toThrow(
      InvalidExtensionDefinitionError,
    );
    expect(isExtensionDeclarations({ "acme.audit": true })).toBe(true);
    expect(isExtensionDeclarations({ BadKey: true })).toBe(false);
    expect(isExtensionDeclarations([])).toBe(false);
  });

  it("clones JSON values strictly and deterministically", () => {
    const cloned = cloneExtensionJsonValue({ z: 1, a: [{ d: true, b: null }] });
    expect(cloned).toEqual({ a: [{ b: null, d: true }], z: 1 });
    expect(Object.isFrozen(cloned)).toBe(true);
    expect(() => cloneExtensionJsonValue(Number.NaN)).toThrow(TypeError);
    expect(() => cloneExtensionJsonValue(undefined)).toThrow(TypeError);
    expect(() => cloneExtensionJsonValue(new Date())).toThrow(TypeError);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => cloneExtensionJsonValue(cycle)).toThrow(TypeError);
  });
});

describe("extension compilation and graph projection", () => {
  it("rejects malformed extension declarations on modules, operations, and apps", () => {
    expect(() =>
      defineModule({
        id: "items",
        operations: [],
        providers: [],
        imports: [],
        exports: [],
        extensions: { BadKey: true },
      }),
    ).toThrow(InvalidModuleDefinitionError);

    expect(() =>
      defineOperation({
        id: "items.list",
        input: {},
        output: { 200: z.object({ ok: z.boolean() }) },
        successStatus: 200,
        errors: [],
        access: publicAccess(),
        transaction: "none",
        dependencies: {},
        extensions: { BadKey: true },
        handler: () => ({ ok: true }),
      }),
    ).toThrow(InvalidOperationDefinitionError);

    const diagnostics = compileErrors(() =>
      defineApp({
        id: "ext-app",
        modules: [],
        extensions: [{ kind: "nope" } as never],
      }),
    );
    expect(diagnostics.map((item) => item.code)).toEqual(["SHIP_APP_EXTENSION_INVALID"]);
  });

  it("reports duplicate extension ids and unregistered extension references", () => {
    const ext = defineExtension({ id: "acme.audit" });
    const unregisteredToken = extensionDependency({
      id: "acme.other.client",
      extensionId: "acme.other",
    });
    const op = defineOperation({
      id: "items.create",
      input: {},
      output: { 200: z.object({ ok: z.boolean() }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: { other: unregisteredToken },
      extensions: { "acme.missing": true },
      handler: () => ({ ok: true }),
    });
    const module = defineModule({
      id: "items",
      operations: [op],
      providers: [
        valueProvider(extensionDependency({ id: "acme.prov.tok", extensionId: "acme.prov" }), {}),
        defineProvider({
          token: dependency<{ ok: true }>("items.service"),
          dependencies: {
            dep: extensionDependency({ id: "acme.dep.tok", extensionId: "acme.dep" }),
          },
          lifetime: "singleton",
          create: () => ({ ok: true as const }),
        }),
      ],
      imports: [],
      exports: [],
      extensions: { "acme.mod": true },
    });

    const diagnostics = compileErrors(() =>
      defineApp({ id: "ext-app", modules: [module], extensions: [ext, ext] }),
    );
    const codes = diagnostics.map((item) => item.code);
    expect(codes).toContain("SHIP_EXTENSION_ID_DUPLICATE");
    expect(codes.filter((code) => code === "SHIP_EXTENSION_UNREGISTERED")).toHaveLength(5);
  });

  it("omits extensions from graph nodes when no extension projects data", () => {
    const op = defineOperation({
      id: "items.read",
      input: {},
      output: { 200: z.object({ ok: z.boolean() }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => ({ ok: true }),
    });
    const module = defineModule({
      id: "items",
      operations: [op],
      providers: [],
      imports: [],
      exports: [],
    });
    const app = defineApp({ id: "plain-app", modules: [module] });

    expect(Object.hasOwn(app.graph, "extensions")).toBe(false);
    expect(Object.hasOwn(app.graph.modules[0]!, "extensions")).toBe(false);
    expect(Object.hasOwn(app.graph.operations[0]!, "extensions")).toBe(false);
  });

  it("supports collect, validate, cross-extension state, checkDependencies, warnings, and deterministic projectGraph", () => {
    const auditBackend = dependency<{ record(entry: string): void }>("acme.audit.backend");
    const quotaExt = defineExtension<
      "acme.quota",
      { readonly ops: readonly string[] },
      undefined,
      { readonly limit: number }
    >({
      id: "acme.quota",
      collect: (context) => {
        const ops: string[] = [];
        for (const module of context.modules) {
          for (const operation of module.operations) {
            const declared = quotaExt.readOperation(operation);
            if (declared) ops.push(operation.id);
          }
        }
        return { ops: Object.freeze(ops.sort()) };
      },
      validate: (context) => {
        for (const module of context.modules) {
          for (const operation of module.operations) {
            const declared = quotaExt.readOperation(operation);
            if (declared && declared.limit <= 0) {
              context.report({
                code: "ACME_QUOTA_NON_POSITIVE",
                severity: "warning",
                message: `operation ${operation.id} has non-positive quota`,
                hint: "Use a positive limit.",
                moduleId: module.id,
                operationId: operation.id,
                path: "extensions.acme.quota.limit",
              });
            }
          }
        }
      },
      projectGraph: (context) => ({
        app: { operations: context.state.ops },
        operations: Object.fromEntries(
          context.state.ops.map((id) => {
            const op = context.operationById.get(id)!;
            return [id, { limit: quotaExt.readOperation(op)!.limit }];
          }),
        ),
      }),
    });

    const auditExt = defineExtension<
      "acme.audit",
      { readonly audited: readonly string[] },
      { readonly retentionDays: number },
      { readonly event: string }
    >({
      id: "acme.audit",
      collect: (context) => {
        const audited: string[] = [];
        for (const module of context.modules) {
          for (const operation of module.operations) {
            if (auditExt.readOperation(operation)) audited.push(operation.id);
          }
        }
        return { audited: Object.freeze(audited.sort()) };
      },
      validate: (context) => {
        const quotaState = context.getExtensionState<{ readonly ops: readonly string[] }>(
          "acme.quota",
        );
        for (const opId of context.state.audited) {
          const owner = context.operationOwners.get(opId)!;
          context.checkDependencies(
            owner,
            { audit: auditBackend },
            {
              operationId: opId,
              pathPrefix: "extensions.acme.audit",
            },
          );
          if (quotaState?.ops.includes(opId)) {
            context.report({
              code: "ACME_AUDIT_QUOTA_COMPOSED",
              severity: "warning",
              message: `operation ${opId} composes audit and quota`,
              hint: "Informational notice.",
              moduleId: owner.id,
              operationId: opId,
            });
          }
        }
      },
      projectGraph: (context) => ({
        app: { count: context.state.audited.length },
        modules: Object.fromEntries(
          context.modules
            .filter((module) => auditExt.readModule(module) !== undefined)
            .map((module) => [module.id, auditExt.readModule(module)!]),
        ),
      }),
    });

    const auditToken = extensionDependency<{ record(entry: string): void }>({
      id: "acme.audit.writer",
      extensionId: "acme.audit",
      role: "writer",
      providerId: auditBackend.id,
    });
    const op = defineOperation({
      id: "items.create",
      input: {},
      output: { 200: z.object({ ok: z.boolean() }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: { audit: auditToken },
      extensions: {
        ...auditExt.operation({ event: "items.created" }),
        ...quotaExt.operation({ limit: 0 }),
      },
      handler: () => ({ ok: true }),
    });
    const itemsModule = defineModule({
      id: "items",
      operations: [op],
      providers: [valueProvider(auditBackend, { record: () => undefined })],
      imports: [],
      exports: [],
      extensions: { ...auditExt.module({ retentionDays: 30 }) },
    });

    const forward = defineApp({
      id: "ext-app",
      modules: [itemsModule],
      extensions: [quotaExt, auditExt],
    });
    const reversed = defineApp({
      id: "ext-app",
      modules: [itemsModule],
      extensions: [auditExt, quotaExt],
    });

    expect(forward.graph).toEqual(reversed.graph);
    expect(Object.keys(forward.graph.extensions!)).toEqual(["acme.audit", "acme.quota"]);
    expect(forward.graph.extensions).toEqual({
      "acme.audit": { count: 1 },
      "acme.quota": { operations: ["items.create"] },
    });
    expect(forward.graph.modules[0]!.extensions).toEqual({
      "acme.audit": { retentionDays: 30 },
    });
    expect(forward.graph.operations[0]!.extensions).toEqual({
      "acme.quota": { limit: 0 },
    });
    expect(forward.graph.operations[0]!.dependencies).toEqual([
      {
        name: "audit",
        providerId: "acme.audit.backend",
        scope: "extension",
        extensionId: "acme.audit",
        extensionRole: "writer",
      },
    ]);
    expect(forward.diagnostics.map((d) => d.code)).toEqual([
      "ACME_AUDIT_QUOTA_COMPOSED",
      "ACME_QUOTA_NON_POSITIVE",
    ]);

    // Missing provider is caught by context.checkDependencies
    const missingProviderModule = defineModule({
      id: "items",
      operations: [
        defineOperation({
          id: "items.create",
          input: {},
          output: { 200: z.object({ ok: z.boolean() }) },
          successStatus: 200,
          errors: [],
          access: publicAccess(),
          transaction: "none",
          dependencies: {},
          extensions: { ...auditExt.operation({ event: "items.created" }) },
          handler: () => ({ ok: true }),
        }),
      ],
      providers: [],
      imports: [],
      exports: [],
    });
    const missingDiagnostics = compileErrors(() =>
      defineApp({ id: "ext-app", modules: [missingProviderModule], extensions: [auditExt] }),
    );
    expect(missingDiagnostics.map((d) => d.code)).toEqual(["SHIP_PROVIDER_MISSING"]);
  });

  it("checks redirected providerId for cycles and captive lifetime", () => {
    const ext = defineExtension({ id: "acme.link" });
    const opDep = dependency<{ value: string }>("items.op");
    const redirected = extensionDependency<{ value: string }>({
      id: "acme.link.op",
      extensionId: "acme.link",
      providerId: opDep.id,
    });
    const singleton = defineProvider({
      token: dependency<{ value: string }>("items.singleton"),
      dependencies: { op: redirected },
      lifetime: "singleton",
      create: ({ services }) => services.op,
    });
    const opProvider = defineProvider({
      token: opDep,
      dependencies: {},
      lifetime: "operation",
      create: () => ({ value: "x" }),
    });
    const module = defineModule({
      id: "items",
      operations: [],
      providers: [singleton, opProvider],
      imports: [],
      exports: [],
    });

    const diagnostics = compileErrors(() =>
      defineApp({ id: "lifetime-app", modules: [module], extensions: [ext] }),
    );
    expect(diagnostics.map((d) => d.code)).toEqual(["SHIP_PROVIDER_LIFETIME_INVALID"]);

    // Cycle through redirected providerId
    const a = dependency<unknown>("items.a");
    const b = dependency<unknown>("items.b");
    const cycleModule = defineModule({
      id: "items",
      operations: [],
      providers: [
        defineProvider({
          token: a,
          dependencies: {
            b: extensionDependency({
              id: "acme.link.b",
              extensionId: "acme.link",
              providerId: b.id,
            }),
          },
          lifetime: "singleton",
          create: () => ({}),
        }),
        defineProvider({
          token: b,
          dependencies: { a },
          lifetime: "singleton",
          create: () => ({}),
        }),
      ],
      imports: [],
      exports: [],
    });
    const cycleDiagnostics = compileErrors(() =>
      defineApp({ id: "cycle-app", modules: [cycleModule], extensions: [ext] }),
    );
    expect(cycleDiagnostics.map((d) => d.code)).toEqual(["SHIP_PROVIDER_DEPENDENCY_CYCLE"]);
  });

  it("handles invalid diagnostics, thrown hooks, and invalid graph projections", () => {
    const badDiag = defineExtension({
      id: "acme.baddiag",
      collect: (context) => {
        context.report({ code: "bad-code", message: "", hint: "" });
      },
    });
    const throwingCollect = defineExtension({
      id: "acme.throw-collect",
      collect: () => {
        throw new Error("boom collect");
      },
    });
    const throwingValidate = defineExtension({
      id: "acme.throw-validate",
      validate: () => {
        throw new Error("boom validate");
      },
    });
    const diagCodes = compileErrors(() =>
      defineApp({
        id: "err-app",
        modules: [],
        extensions: [badDiag, throwingCollect, throwingValidate],
      }),
    ).map((d) => d.code);
    expect(diagCodes).toContain("SHIP_EXTENSION_DIAGNOSTIC_INVALID");
    expect(diagCodes.filter((c) => c === "SHIP_EXTENSION_HOOK_FAILED")).toHaveLength(2);

    const throwingGraph = defineExtension({
      id: "acme.throw-graph",
      projectGraph: () => {
        throw new Error("boom graph");
      },
    });
    expect(
      compileErrors(() => defineApp({ id: "err-app", modules: [], extensions: [throwingGraph] }))[0]
        ?.code,
    ).toBe("SHIP_EXTENSION_HOOK_FAILED");

    const badGraph = defineExtension({
      id: "acme.bad-graph",
      projectGraph: () => ({ extra: true }) as never,
    });
    expect(
      compileErrors(() => defineApp({ id: "err-app", modules: [], extensions: [badGraph] }))[0]
        ?.code,
    ).toBe("SHIP_EXTENSION_GRAPH_INVALID");

    const badModuleGraph = defineExtension({
      id: "acme.bad-mod",
      projectGraph: () => ({ modules: { missing: true } }),
    });
    expect(
      compileErrors(() =>
        defineApp({ id: "err-app", modules: [], extensions: [badModuleGraph] }),
      )[0]?.code,
    ).toBe("SHIP_EXTENSION_GRAPH_INVALID");

    const badOpGraph = defineExtension({
      id: "acme.bad-op",
      projectGraph: () => ({ operations: { "missing.op": true } }),
    });
    expect(
      compileErrors(() => defineApp({ id: "err-app", modules: [], extensions: [badOpGraph] }))[0]
        ?.code,
    ).toBe("SHIP_EXTENSION_GRAPH_INVALID");

    const nonJsonGraph = defineExtension({
      id: "acme.non-json",
      projectGraph: () => ({ app: { value: Number.NaN } }),
    });
    expect(
      compileErrors(() => defineApp({ id: "err-app", modules: [], extensions: [nonJsonGraph] }))[0]
        ?.code,
    ).toBe("SHIP_EXTENSION_GRAPH_INVALID");
  });
});

describe("extension runtime seams", () => {
  it("binds extension dependencies with and without bindDependency and wraps bind errors", async () => {
    const rawBackend = dependency<{ readonly prefix: string }>("acme.audit.backend");
    const scopedToken = extensionDependency<
      { readonly prefix: string },
      { record(entry: string): string }
    >({
      id: "acme.audit.scoped",
      extensionId: "acme.audit",
      providerId: rawBackend.id,
    });
    const fallbackToken = extensionDependency<{ readonly prefix: string }>({
      id: "acme.plain.fallback",
      extensionId: "acme.plain",
      providerId: rawBackend.id,
    });
    const uowToken = unitOfWorkDependency<TestScope>("database.primary");

    const auditExt = defineExtension({
      id: "acme.audit",
      bindDependency: async ({ scope, resolveProvider, token }) => {
        const backend = (await resolveProvider(token.providerId ?? token.id)) as {
          readonly prefix: string;
        };
        const activeScope = scope as TestScope | undefined;
        return {
          record: (entry: string) => {
            const line = `${backend.prefix}:${activeScope?.id ?? "none"}:${entry}`;
            activeScope?.writes.push(line);
            return line;
          },
        };
      },
    });
    const plainExt = defineExtension({ id: "acme.plain" });

    const commitLog: string[] = [];
    const module = defineModule({
      id: "items",
      operations: [
        defineOperation({
          id: "items.write",
          input: {},
          output: { 200: z.object({ recorded: z.string(), prefix: z.string() }) },
          successStatus: 200,
          errors: [],
          access: publicAccess(),
          transaction: "write",
          dependencies: { tx: uowToken, audit: scopedToken, plain: fallbackToken },
          handler: ({ services }) => ({
            recorded: services.audit.record("write"),
            prefix: services.plain.prefix,
          }),
        }),
        defineOperation({
          id: "items.read",
          input: {},
          output: { 200: z.object({ recorded: z.string() }) },
          successStatus: 200,
          errors: [],
          access: publicAccess(),
          transaction: "none",
          dependencies: { audit: scopedToken },
          handler: ({ services }) => ({ recorded: services.audit.record("read") }),
        }),
      ],
      providers: [
        valueProvider(rawBackend, { prefix: "audit" }),
        valueProvider(uowToken, createFakeUnitOfWork("database.primary", { commitLog })),
      ],
      imports: [],
      exports: [],
    });

    const executor = createExecutor(
      defineApp({ id: "bind-app", modules: [module], extensions: [auditExt, plainExt] }),
    );
    const writeResult = await executor.run("items.write", {});
    expect(writeResult).toMatchObject({
      ok: true,
      data: { recorded: "audit:1:write", prefix: "audit" },
    });
    expect(commitLog).toEqual(["audit:1:write"]);

    const readResult = await executor.run("items.read", {});
    expect(readResult).toMatchObject({ ok: true, data: { recorded: "audit:none:read" } });

    const failingBind = defineExtension({
      id: "acme.audit",
      bindDependency: () => {
        throw new Error("bind boom");
      },
    });
    const failingExecutor = createExecutor(
      defineApp({ id: "bind-fail", modules: [module], extensions: [failingBind, plainExt] }),
    );
    await expect(failingExecutor.run("items.read", {})).rejects.toMatchObject({
      code: "SHIP_OPERATION_EXTENSION_BIND_FAILED",
    });
  });

  it("composes wrapExecution in registration order with isolated executorStore, short-circuit, and failure observation", async () => {
    const events: string[] = [];
    const outer = defineExtension({
      id: "acme.outer",
      wrapExecution: async ({ operation, executorStore }, next) => {
        const count = ((executorStore.get(operation.id) as number | undefined) ?? 0) + 1;
        executorStore.set(operation.id, count);
        events.push(`outer:before:${count}`);
        const result = await next();
        events.push(`outer:after:${result.ok ? "ok" : result.error.code}`);
        return result;
      },
    });
    const inner = defineExtension<
      "acme.inner",
      undefined,
      undefined,
      { readonly mode: "pass" | "short-circuit" | "throw-declared" | "throw-unexpected" }
    >({
      id: "acme.inner",
      wrapExecution: async ({ operation }, next) => {
        const cfg = inner.readOperation(operation);
        if (cfg?.mode === "short-circuit") {
          return {
            ok: false,
            status: 429,
            error: { code: "QUOTA_EXCEEDED", message: "Quota exceeded" },
            requestId: "short-circuit",
          };
        }
        if (cfg?.mode === "throw-declared") {
          throw operationFailure(quotaExceeded);
        }
        if (cfg?.mode === "throw-unexpected") {
          throw new Error("unexpected inner failure");
        }
        events.push("inner:before");
        const result = await next();
        events.push(`inner:after:${result.ok ? "ok" : result.error.code}`);
        return result;
      },
    });

    const module = defineModule({
      id: "items",
      operations: [
        defineOperation({
          id: "items.run",
          input: { body: z.object({ fail: z.boolean() }) },
          output: { 200: z.object({ ok: z.boolean() }) },
          successStatus: 200,
          errors: [conflictError],
          access: publicAccess(),
          transaction: "none",
          dependencies: {},
          handler: ({ input }) => {
            events.push("handler");
            if (input.body.fail) throw operationFailure(conflictError);
            return { ok: true };
          },
        }),
        defineOperation({
          id: "items.blocked",
          input: {},
          output: { 200: z.object({ ok: z.boolean() }) },
          successStatus: 200,
          errors: [quotaExceeded],
          access: publicAccess(),
          transaction: "none",
          dependencies: {},
          extensions: { ...inner.operation({ mode: "short-circuit" }) },
          handler: () => {
            events.push("should-not-run");
            return { ok: true };
          },
        }),
        defineOperation({
          id: "items.declared",
          input: {},
          output: { 200: z.object({ ok: z.boolean() }) },
          successStatus: 200,
          errors: [quotaExceeded],
          access: publicAccess(),
          transaction: "none",
          dependencies: {},
          extensions: { ...inner.operation({ mode: "throw-declared" }) },
          handler: () => ({ ok: true }),
        }),
        defineOperation({
          id: "items.unexpected",
          input: {},
          output: { 200: z.object({ ok: z.boolean() }) },
          successStatus: 200,
          errors: [],
          access: publicAccess(),
          transaction: "none",
          dependencies: {},
          extensions: { ...inner.operation({ mode: "throw-unexpected" }) },
          handler: () => ({ ok: true }),
        }),
      ],
      providers: [],
      imports: [],
      exports: [],
    });

    const app = defineApp({ id: "wrap-app", modules: [module], extensions: [outer, inner] });
    const executorA = createExecutor(app);
    const executorB = createExecutor(app);

    await executorA.run("items.run", { body: { fail: false } });
    await executorA.run("items.run", { body: { fail: true } });
    await executorB.run("items.run", { body: { fail: false } });
    expect(events).toEqual([
      "outer:before:1",
      "inner:before",
      "handler",
      "inner:after:ok",
      "outer:after:ok",
      "outer:before:2",
      "inner:before",
      "handler",
      "inner:after:ITEM_CONFLICT",
      "outer:after:ITEM_CONFLICT",
      "outer:before:1",
      "inner:before",
      "handler",
      "inner:after:ok",
      "outer:after:ok",
    ]);

    events.length = 0;
    const blocked = await executorA.run("items.blocked", {});
    expect(blocked).toMatchObject({ ok: false, status: 429, error: { code: "QUOTA_EXCEEDED" } });
    expect(events).toEqual(["outer:before:1", "outer:after:QUOTA_EXCEEDED"]);

    const declared = await executorA.run("items.declared", {});
    expect(declared).toMatchObject({ ok: false, status: 429, error: { code: "QUOTA_EXCEEDED" } });

    await expect(executorA.run("items.unexpected", {})).rejects.toMatchObject({
      code: "SHIP_OPERATION_EXTENSION_FAILED",
    });
  });

  it("wraps transactions with scope, transactionMode, and attempt across retries and rollbacks", async () => {
    const uowToken = unitOfWorkDependency<TestScope>("database.primary");
    const commitLog: string[] = [];
    const seenAttempts: string[] = [];

    const txExt = defineExtension<
      "acme.tx",
      undefined,
      undefined,
      { readonly failAfter?: boolean }
    >({
      id: "acme.tx",
      wrapTransaction: async ({ scope, transactionMode, attempt, operation }, next) => {
        const testScope = scope as TestScope;
        seenAttempts.push(`before:${transactionMode}:${attempt}:${testScope.id}`);
        const result = await next();
        seenAttempts.push(`after:${attempt}:${testScope.id}`);
        if (txExt.readOperation(operation)?.failAfter) {
          throw new Error("tx ext boom");
        }
        testScope.writes.push(`tx-audit:${attempt}`);
        return result;
      },
    });

    const module = defineModule({
      id: "items",
      operations: [
        defineOperation({
          id: "items.retry",
          input: {},
          output: { 200: z.object({ ok: z.boolean() }) },
          successStatus: 200,
          errors: [],
          access: publicAccess(),
          transaction: { mode: "write", retry: { on: ["serialization"], attempts: 3 } },
          dependencies: { tx: uowToken },
          handler: ({ services }) => {
            services.tx.writes.push(`handler:${services.tx.id}`);
            return { ok: true };
          },
        }),
        defineOperation({
          id: "items.rollback",
          input: {},
          output: { 200: z.object({ ok: z.boolean() }) },
          successStatus: 200,
          errors: [],
          access: publicAccess(),
          transaction: "write",
          dependencies: { tx: uowToken },
          extensions: { ...txExt.operation({ failAfter: true }) },
          handler: ({ services }) => {
            services.tx.writes.push(`handler-rollback:${services.tx.id}`);
            return { ok: true };
          },
        }),
      ],
      providers: [
        valueProvider(
          uowToken,
          createFakeUnitOfWork("database.primary", { failAttempts: 1, commitLog }),
        ),
      ],
      imports: [],
      exports: [],
    });

    const executor = createExecutor(
      defineApp({ id: "tx-app", modules: [module], extensions: [txExt] }),
    );
    const retried = await executor.run("items.retry", {});
    expect(retried).toMatchObject({ ok: true, attempts: 2 });
    expect(seenAttempts).toEqual([
      "before:write:1:1",
      "after:1:1",
      "before:write:2:2",
      "after:2:2",
    ]);
    expect(commitLog).toEqual(["handler:2", "tx-audit:2"]);

    commitLog.length = 0;
    await expect(executor.run("items.rollback", {})).rejects.toMatchObject({
      code: "SHIP_OPERATION_EXTENSION_FAILED",
    });
    expect(commitLog).toEqual([]);
    const rollbackError = await executor.run("items.rollback", {}).catch((e: unknown) => e);
    expect(rollbackError).toBeInstanceOf(OperationExecutionError);
  });
});

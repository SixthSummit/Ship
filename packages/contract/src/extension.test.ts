import {
  defineApp,
  defineExtension,
  defineModule,
  defineOperation,
  publicAccess,
} from "@sixthsummit/ship-core";
import { http } from "@sixthsummit/ship-hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createHttpOperationClient } from "./client.js";
import { projectOpenApi } from "./openapi.js";
import { fingerprintClientContract, projectClientContract } from "./project.js";
import { ContractProjectionError } from "./schema.js";

function simpleApp(extensions: Parameters<typeof defineApp>[0]["extensions"] = []) {
  const readOp = defineOperation({
    id: "items.read",
    transport: http.get("/items"),
    input: {},
    output: { 200: z.object({ ok: z.boolean() }) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: () => ({ ok: true }),
  });
  const internalOp = defineOperation({
    id: "items.internal",
    transport: http.post("/items/internal"),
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
    operations: [readOp, internalOp],
    providers: [],
    imports: [],
    exports: [],
  });
  return defineApp({ id: "contract-ext", modules: [module], extensions });
}

describe("contract extension projection", () => {
  it("omits extensions when no extension projects data and preserves fingerprints", () => {
    const plain = projectClientContract(simpleApp());
    const silent = projectClientContract(
      simpleApp([defineExtension({ id: "acme.silent", projectContract: () => undefined })]),
    );
    expect(Object.hasOwn(plain, "extensions")).toBe(false);
    expect(Object.hasOwn(plain.operations[0]!, "extensions")).toBe(false);
    expect(silent).toEqual(plain);
    expect(fingerprintClientContract(silent)).toBe(fingerprintClientContract(plain));
  });

  it("projects deterministic, frozen schemas and excludes operations in contract and OpenAPI", () => {
    const alpha = defineExtension({
      id: "acme.alpha",
      projectContract: ({ projectSchema, options }) => ({
        app: {
          mode:
            typeof options.extensions === "object" && options.extensions !== null
              ? "configured"
              : "default",
          meta: projectSchema(z.object({ version: z.number() }), {
            path: "app.meta",
            io: "output",
          }),
        },
        operations: {
          "items.read": { public: true },
        },
        excludeOperations: ["items.internal"],
      }),
    });
    const beta = defineExtension({
      id: "acme.beta",
      projectContract: () => ({
        app: { enabled: true },
      }),
    });

    const forward = projectClientContract(simpleApp([alpha, beta]), {
      extensions: { "acme.alpha": { enabled: true } },
    });
    const reversed = projectClientContract(simpleApp([beta, alpha]), {
      extensions: { "acme.alpha": { enabled: true } },
    });

    expect(forward).toEqual(reversed);
    expect(Object.keys(forward.extensions!)).toEqual(["acme.alpha", "acme.beta"]);
    expect(forward.extensions).toMatchObject({
      "acme.alpha": {
        mode: "configured",
        meta: { vendor: "zod", jsonSchema: { type: "object", required: ["version"] } },
      },
      "acme.beta": { enabled: true },
    });
    expect(forward.operations.map((op) => op.id)).toEqual(["items.read"]);
    expect(forward.operations[0]!.extensions).toEqual({
      "acme.alpha": { public: true },
    });
    expect(Object.isFrozen(forward.extensions)).toBe(true);

    const openApi = projectOpenApi(simpleApp([alpha, beta]), {
      title: "Ext API",
      version: "1.0.0",
    });
    expect(openApi["x-ship-extensions"]).toMatchObject({
      "acme.alpha": { mode: "default" },
      "acme.beta": { enabled: true },
    });
    const itemsGet = (openApi.paths["/items"] as Record<string, Record<string, unknown>>).get!;
    expect(itemsGet["x-ship-extensions"]).toEqual({ "acme.alpha": { public: true } });
    expect(openApi.paths["/items/internal"]).toBeUndefined();
  });

  it("rejects invalid projections, thrown hooks, and malformed client contract extensions", () => {
    const cases: readonly (readonly [string, () => unknown])[] = [
      [
        "unknown key",
        () =>
          projectClientContract(
            simpleApp([
              defineExtension({
                id: "acme.bad",
                projectContract: () => ({ extra: true }) as never,
              }),
            ]),
          ),
      ],
      [
        "unknown op in operations",
        () =>
          projectClientContract(
            simpleApp([
              defineExtension({
                id: "acme.bad",
                projectContract: () => ({ operations: { "items.missing": true } }),
              }),
            ]),
          ),
      ],
      [
        "unknown op in excludeOperations",
        () =>
          projectClientContract(
            simpleApp([
              defineExtension({
                id: "acme.bad",
                projectContract: () => ({ excludeOperations: ["items.missing"] }),
              }),
            ]),
          ),
      ],
      [
        "non-json value",
        () =>
          projectClientContract(
            simpleApp([
              defineExtension({
                id: "acme.bad",
                projectContract: () => ({ app: { value: Number.POSITIVE_INFINITY } }),
              }),
            ]),
          ),
      ],
    ];
    for (const [_label, execute] of cases) {
      expect(execute).toThrow(ContractProjectionError);
      try {
        execute();
      } catch (error) {
        expect((error as ContractProjectionError).code).toBe("SHIP_CONTRACT_EXTENSION_INVALID");
      }
    }

    expect(() =>
      projectClientContract(
        simpleApp([
          defineExtension({
            id: "acme.boom",
            projectContract: () => {
              throw new Error("contract boom");
            },
          }),
        ]),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "SHIP_CONTRACT_EXTENSION_FAILED",
      }),
    );

    const valid = projectClientContract(simpleApp());
    expect(() =>
      createHttpOperationClient(
        { ...valid, extensions: "bad" as never },
        { baseUrl: "http://localhost" },
      ),
    ).toThrow();
    expect(() =>
      createHttpOperationClient(
        {
          ...valid,
          operations: [{ ...valid.operations[0]!, extensions: [] as never }],
        },
        { baseUrl: "http://localhost" },
      ),
    ).toThrow();
  });
});

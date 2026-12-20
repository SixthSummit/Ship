import { describe, expect, it } from "vitest";
import { checkContractCompatibility } from "./compatibility.js";
import type { ClientContract, ClientContractOperation } from "./manifest.js";

function baseOperation(overrides: Partial<ClientContractOperation> = {}): ClientContractOperation {
  return {
    id: "accounts.read",
    input: {
      params: {
        vendor: "zod",
        jsonSchema: {
          type: "object",
          properties: { accountId: { type: "string" } },
          required: ["accountId"],
        },
      },
    },
    success: [
      {
        status: 200,
        vendor: "zod",
        jsonSchema: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            note: { type: "string" },
          },
          required: ["id", "name"],
          additionalProperties: false,
        },
      },
    ],
    errors: [
      {
        code: "ACCOUNT_NOT_FOUND",
        status: 404,
        message: "Not found",
        details: {
          vendor: "zod",
          jsonSchema: {
            type: "object",
            properties: { accountId: { type: "string" } },
            required: ["accountId"],
            additionalProperties: false,
          },
        },
      },
    ],
    access: { kind: "public" },
    transport: {
      kind: "http",
      metadata: {
        method: "GET",
        path: "/accounts/:accountId",
        response: "json",
        contentType: "application/json",
      },
    },
    ...overrides,
  };
}

function makeContract(overrides: Partial<ClientContract> = {}): ClientContract {
  return {
    schemaVersion: 1,
    appId: "compat-app",
    operations: [baseOperation()],
    channels: {},
    attachments: {},
    ...overrides,
  };
}

describe("checkContractCompatibility", () => {
  it("rejects malformed contract arguments", () => {
    expect(() => checkContractCompatibility(null as never, makeContract())).toThrow(TypeError);
    expect(() => checkContractCompatibility(makeContract(), { appId: "" } as never)).toThrow(
      TypeError,
    );
  });

  it("treats identical contracts and legacy pre-1.6 metadata as compatible", () => {
    const legacy = makeContract({
      fingerprint: `sha256:${"a".repeat(64)}`,
      operations: [
        baseOperation({
          transaction: { mode: "read", isolation: "serializable" },
        }),
      ],
    });
    const current = makeContract();

    const report = checkContractCompatibility(legacy, current);
    expect(report.compatible).toBe(true);
    expect(report.breaking).toEqual([]);
    expect(report.additive).toEqual([]);
    expect(report.summary).toEqual({
      breaking: 0,
      additive: 0,
      operationsChecked: 1,
      operationsAdded: 0,
      operationsRemoved: 0,
    });
    expect(Object.isFrozen(report)).toBe(true);
  });

  it("ignores non-structural JSON Schema annotations", () => {
    const base = makeContract();
    const candidate = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                $schema: "https://json-schema.org/draft/2020-12/schema",
                title: "Account",
                description: "Account summary",
                $comment: "docs only",
                examples: [{ id: "1", name: "Ada" }],
                type: "object",
                properties: {
                  id: { type: "string", description: "id" },
                  name: { type: "string", default: "anon" },
                  note: { type: "string" },
                },
                required: ["id", "name"],
                additionalProperties: false,
              },
            },
          ],
        }),
      ],
    });

    const report = checkContractCompatibility(base, candidate);
    expect(report.compatible).toBe(true);
    expect(report.additive).toEqual([]);
  });

  it("reports schemaVersion and appId changes as breaking", () => {
    const report = checkContractCompatibility(
      makeContract(),
      makeContract({ schemaVersion: 2 as 1, appId: "other-app" }),
    );
    expect(report.compatible).toBe(false);
    expect(report.breaking.map((c) => c.code)).toEqual([
      "SHIP_COMPAT_APP_ID_CHANGED",
      "SHIP_COMPAT_SCHEMA_VERSION_CHANGED",
    ]);
  });

  it("classifies added operations as additive and removed operations as breaking", () => {
    const added = baseOperation({ id: "audit.list" });
    const report = checkContractCompatibility(
      makeContract({ operations: [baseOperation(), baseOperation({ id: "legacy.drop" })] }),
      makeContract({ operations: [baseOperation(), added] }),
    );
    expect(report.compatible).toBe(false);
    expect(report.breaking.map((c) => c.code)).toEqual(["SHIP_COMPAT_OPERATION_REMOVED"]);
    expect(report.additive.map((c) => c.code)).toEqual(["SHIP_COMPAT_OPERATION_ADDED"]);
    expect(report.summary.operationsAdded).toBe(1);
    expect(report.summary.operationsRemoved).toBe(1);
  });

  it("classifies additive output properties safely even with Zod 4 additionalProperties: false", () => {
    const candidate = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  name: { type: "string" },
                  note: { type: "string" },
                  tier: { type: "string" },
                  extraOptional: { type: "boolean" },
                },
                required: ["id", "name", "note", "tier"],
                additionalProperties: false,
              },
            },
          ],
        }),
      ],
    });
    const report = checkContractCompatibility(makeContract(), candidate);
    expect(report.compatible).toBe(true);
    expect(report.additive.map((c) => c.code)).toContain("SHIP_COMPAT_OUTPUT_FIELD_ADDED");
    expect(report.additive.map((c) => c.code)).toContain(
      "SHIP_COMPAT_OUTPUT_FIELD_BECAME_REQUIRED",
    );
  });

  it("rejects removed output fields and required-to-optional output changes", () => {
    const candidate = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { id: { type: "string" } },
                required: [],
                additionalProperties: false,
              },
            },
          ],
        }),
      ],
    });
    const report = checkContractCompatibility(makeContract(), candidate);
    expect(report.compatible).toBe(false);
    const codes = report.breaking.map((c) => c.code);
    expect(codes).toContain("SHIP_COMPAT_OUTPUT_FIELD_REMOVED");
    expect(codes).toContain("SHIP_COMPAT_OUTPUT_FIELD_BECAME_OPTIONAL");
  });

  it("classifies input location additions and removals accurately", () => {
    const withOptionalLocations = makeContract({
      operations: [
        baseOperation({
          input: {
            params: baseOperation().input.params,
            query: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { includeAudit: { type: "boolean" } },
              },
            },
            headers: {
              vendor: "zod",
              jsonSchema: { type: "object", properties: { "x-trace": { type: "string" } } },
            },
          },
        }),
      ],
    });
    const additive = checkContractCompatibility(makeContract(), withOptionalLocations);
    expect(additive.compatible).toBe(true);
    expect(additive.additive.map((c) => c.code)).toEqual([
      "SHIP_COMPAT_INPUT_LOCATION_ADDED_OPTIONAL",
      "SHIP_COMPAT_INPUT_LOCATION_ADDED_OPTIONAL",
    ]);

    const withRequiredLocations = makeContract({
      operations: [
        baseOperation({
          input: {
            params: baseOperation().input.params,
            query: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { tenantId: { type: "string" } },
                required: ["tenantId"],
              },
            },
            body: {
              vendor: "zod",
              jsonSchema: { type: "object", properties: { reason: { type: "string" } } },
            },
          },
        }),
      ],
    });
    const breakingAdded = checkContractCompatibility(makeContract(), withRequiredLocations);
    expect(breakingAdded.compatible).toBe(false);
    expect(breakingAdded.breaking.map((c) => c.code)).toEqual([
      "SHIP_COMPAT_INPUT_LOCATION_ADDED_REQUIRED",
      "SHIP_COMPAT_INPUT_LOCATION_ADDED_REQUIRED",
    ]);

    const withWildcardBody = makeContract({
      operations: [
        baseOperation({
          input: {
            params: baseOperation().input.params,
            body: { vendor: "zod", jsonSchema: {} },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(makeContract(), withWildcardBody).compatible).toBe(true);

    const removedLocation = makeContract({ operations: [baseOperation({ input: {} })] });
    const breakingRemoved = checkContractCompatibility(makeContract(), removedLocation);
    expect(breakingRemoved.compatible).toBe(false);
    expect(breakingRemoved.breaking.map((c) => c.code)).toEqual([
      "SHIP_COMPAT_INPUT_LOCATION_REMOVED",
    ]);
  });

  it("checks input object field additions, removals, optionality, and additionalProperties", () => {
    const base = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: {
                  a: { type: "string" },
                  b: { type: "string" },
                  c: { type: "string" },
                },
                required: ["a", "b"],
              },
            },
          },
        }),
      ],
    });
    const additiveCandidate = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: {
                  a: { type: "string" },
                  b: { type: "string" },
                  c: { type: "string" },
                  d: { type: "string" },
                },
                required: ["a"],
              },
            },
          },
        }),
      ],
    });
    const additive = checkContractCompatibility(base, additiveCandidate);
    expect(additive.compatible).toBe(true);
    expect(additive.additive.map((c) => c.code)).toContain(
      "SHIP_COMPAT_INPUT_OPTIONAL_FIELD_ADDED",
    );
    expect(additive.additive.map((c) => c.code)).toContain(
      "SHIP_COMPAT_INPUT_FIELD_BECAME_OPTIONAL",
    );

    const breakingCandidate = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: {
                  a: { type: "string" },
                  c: { type: "string" },
                  e: { type: "number" },
                },
                required: ["a", "c", "e"],
                additionalProperties: false,
              },
            },
          },
        }),
      ],
    });
    const breaking = checkContractCompatibility(base, breakingCandidate);
    expect(breaking.compatible).toBe(false);
    const codes = breaking.breaking.map((c) => c.code);
    expect(codes).toContain("SHIP_COMPAT_INPUT_FIELD_REMOVED");
    expect(codes).toContain("SHIP_COMPAT_INPUT_REQUIRED_FIELD_ADDED");
    expect(codes).toContain("SHIP_COMPAT_INPUT_FIELD_BECAME_REQUIRED");
    expect(codes).toContain("SHIP_COMPAT_INPUT_SCHEMA_INCOMPATIBLE");
  });

  it("handles relaxed input additionalProperties and record schemas", () => {
    const strictInput = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { id: { type: "string" } },
                additionalProperties: false,
              },
            },
          },
        }),
      ],
    });
    const looseInput = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: { type: "object", properties: { id: { type: "string" } } },
            },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(strictInput, looseInput).compatible).toBe(true);

    const narrowedRecord = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { id: { type: "string" } },
                additionalProperties: { type: "string" },
              },
            },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(looseInput, narrowedRecord).compatible).toBe(false);

    const numberRecord = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: {},
                additionalProperties: { type: "number" },
              },
            },
          },
        }),
      ],
    });
    const intRecord = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: {},
                additionalProperties: { type: "integer" },
              },
            },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(numberRecord, intRecord).compatible).toBe(false);

    const outputNumRec = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: { type: "object", additionalProperties: { type: "number" } },
            },
          ],
        }),
      ],
    });
    const outputIntRec = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: { type: "object", additionalProperties: { type: "integer" } },
            },
          ],
        }),
      ],
    });
    expect(checkContractCompatibility(outputNumRec, outputIntRec).compatible).toBe(true);
    expect(checkContractCompatibility(outputIntRec, outputNumRec).compatible).toBe(false);
  });

  it("handles codecs, wildcards, integer/number variance, enums, and constraints", () => {
    const codecBase = makeContract({
      operations: [
        baseOperation({
          input: {
            body: { vendor: "zod", codec: "date.iso", jsonSchema: { type: "string" } },
          },
        }),
      ],
    });
    const codecNext = makeContract({
      operations: [
        baseOperation({
          input: {
            body: { vendor: "zod", codec: "custom.date", jsonSchema: { type: "string" } },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(codecBase, codecNext).compatible).toBe(false);

    const wildcardBase = makeContract({
      operations: [
        baseOperation({
          input: { body: { vendor: "zod", jsonSchema: {} } },
          success: [{ status: 200, vendor: "zod", jsonSchema: {} }],
        }),
      ],
    });
    const concrete = makeContract({
      operations: [
        baseOperation({
          input: { body: { vendor: "zod", jsonSchema: { type: "string" } } },
          success: [{ status: 200, vendor: "zod", jsonSchema: { type: "string" } }],
        }),
      ],
    });
    const wildToConcrete = checkContractCompatibility(wildcardBase, concrete);
    expect(wildToConcrete.compatible).toBe(false);
    expect(wildToConcrete.breaking.map((c) => c.path)).toEqual(["input.body"]);
    expect(wildToConcrete.additive.map((c) => c.path)).toEqual(["output.200"]);

    const concreteToWild = checkContractCompatibility(concrete, wildcardBase);
    expect(concreteToWild.compatible).toBe(false);
    expect(concreteToWild.breaking.map((c) => c.path)).toEqual(["output.200"]);
    expect(concreteToWild.additive.map((c) => c.path)).toEqual(["input.body"]);

    const intIn = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "integer",
                minimum: -9007199254740991,
                maximum: 9007199254740991,
              },
            },
          },
          success: [{ status: 200, vendor: "zod", jsonSchema: { type: "number" } }],
        }),
      ],
    });
    const numIn = makeContract({
      operations: [
        baseOperation({
          input: { body: { vendor: "zod", jsonSchema: { type: "number" } } },
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                type: "integer",
                minimum: -9007199254740991,
                maximum: 9007199254740991,
              },
            },
          ],
        }),
      ],
    });
    expect(checkContractCompatibility(intIn, numIn).compatible).toBe(true);
    expect(checkContractCompatibility(numIn, intIn).compatible).toBe(false);

    const enumBase = makeContract({
      operations: [
        baseOperation({
          input: { body: { vendor: "zod", jsonSchema: { type: "string", enum: ["a", "b"] } } },
          success: [
            { status: 200, vendor: "zod", jsonSchema: { type: "string", enum: ["a", "b"] } },
          ],
        }),
      ],
    });
    const enumWider = makeContract({
      operations: [
        baseOperation({
          input: { body: { vendor: "zod", jsonSchema: { type: "string", enum: ["a", "b", "c"] } } },
          success: [{ status: 200, vendor: "zod", jsonSchema: { type: "string", const: "a" } }],
        }),
      ],
    });
    expect(checkContractCompatibility(enumBase, enumWider).compatible).toBe(true);
    expect(checkContractCompatibility(enumWider, enumBase).compatible).toBe(false);

    const openString = makeContract({
      operations: [
        baseOperation({
          input: { body: { vendor: "zod", jsonSchema: { type: "string" } } },
          success: [{ status: 200, vendor: "zod", jsonSchema: { type: "string" } }],
        }),
      ],
    });
    expect(checkContractCompatibility(openString, enumBase).compatible).toBe(false);
    expect(checkContractCompatibility(enumBase, openString).compatible).toBe(false);

    const badEnumType = makeContract({
      operations: [
        baseOperation({
          input: { body: { vendor: "zod", jsonSchema: { type: "number", enum: [1, 2] } } },
        }),
      ],
    });
    expect(checkContractCompatibility(openString, badEnumType).compatible).toBe(false);
  });

  it("handles unions, nullable type arrays, and discriminated unions", () => {
    const unionBase = makeContract({
      operations: [
        baseOperation({
          input: { body: { vendor: "zod", jsonSchema: { type: ["string"] } } },
          success: [{ status: 200, vendor: "zod", jsonSchema: { type: ["string", "null"] } }],
        }),
      ],
    });
    const unionCompat = makeContract({
      operations: [
        baseOperation({
          input: { body: { vendor: "zod", jsonSchema: { type: ["string", "null"] } } },
          success: [{ status: 200, vendor: "zod", jsonSchema: { type: "string" } }],
        }),
      ],
    });
    expect(checkContractCompatibility(unionBase, unionCompat).compatible).toBe(true);
    expect(checkContractCompatibility(unionCompat, unionBase).compatible).toBe(false);

    const discBase = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                oneOf: [
                  {
                    type: "object",
                    properties: { kind: { type: "string", const: "a" }, x: { type: "string" } },
                    required: ["kind", "x"],
                  },
                  {
                    type: "object",
                    properties: { kind: { type: "string", const: "b" }, y: { type: "number" } },
                    required: ["kind", "y"],
                  },
                ],
              },
            },
          ],
        }),
      ],
    });
    const discAdditive = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                oneOf: [
                  {
                    type: "object",
                    properties: {
                      kind: { type: "string", const: "a" },
                      x: { type: "string" },
                      extra: { type: "boolean" },
                    },
                    required: ["kind", "x"],
                  },
                ],
              },
            },
          ],
        }),
      ],
    });
    const discAddReport = checkContractCompatibility(discBase, discAdditive);
    expect(discAddReport.compatible).toBe(true);
    expect(discAddReport.additive.some((c) => c.path.includes("oneOf:a"))).toBe(true);

    const discBreaking = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                oneOf: [
                  {
                    type: "object",
                    properties: { kind: { type: "string", const: "c" } },
                    required: ["kind"],
                  },
                ],
              },
            },
          ],
        }),
      ],
    });
    expect(checkContractCompatibility(discBase, discBreaking).compatible).toBe(false);
    expect(checkContractCompatibility(discBreaking, discBase).compatible).toBe(false);

    const anyOfBase = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                anyOf: [{ type: "string" }, { type: "number" }],
              },
            },
          },
        }),
      ],
    });
    const anyOfWider = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
              },
            },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(anyOfBase, anyOfWider).compatible).toBe(true);
    expect(checkContractCompatibility(anyOfWider, anyOfBase).compatible).toBe(false);
  });

  it("checks string, number, array, and tuple constraints", () => {
    const base = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: {
                  s: { type: "string", minLength: 2, maxLength: 10, format: "email" },
                  n: { type: "number", minimum: 1, maximum: 10, multipleOf: 1 },
                  arr: {
                    type: "array",
                    items: { type: "string" },
                    minItems: 1,
                    maxItems: 5,
                    uniqueItems: true,
                  },
                  tup: {
                    type: "array",
                    prefixItems: [{ type: "string" }, { type: "number" }],
                  },
                },
                required: ["s", "n", "arr", "tup"],
              },
            },
          },
        }),
      ],
    });
    const relaxed = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: {
                  s: { type: "string", minLength: 1, maxLength: 20 },
                  n: { type: "number", minimum: 0, maximum: 100 },
                  arr: {
                    type: "array",
                    items: { type: "string" },
                    minItems: 0,
                    maxItems: 10,
                    uniqueItems: false,
                  },
                  tup: {
                    type: "array",
                    prefixItems: [{ type: "string" }, { type: "number" }],
                  },
                },
                required: ["s", "n", "arr", "tup"],
              },
            },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(base, relaxed).compatible).toBe(true);

    const tightened = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: {
                  s: {
                    type: "string",
                    minLength: 5,
                    maxLength: 8,
                    pattern: "^[a-z]+$",
                    format: "uuid",
                  },
                  n: { type: "number", minimum: 2, maximum: 9, exclusiveMinimum: 1, multipleOf: 2 },
                  arr: {
                    type: "array",
                    items: { type: "number" },
                    minItems: 2,
                    maxItems: 3,
                  },
                  tup: {
                    type: "array",
                    prefixItems: [{ type: "string" }],
                  },
                },
                required: ["s", "n", "arr", "tup"],
              },
            },
          },
        }),
      ],
    });
    const report = checkContractCompatibility(base, tightened);
    expect(report.compatible).toBe(false);
    expect(report.breaking.length).toBeGreaterThanOrEqual(8);
  });

  it("checks transport, requestBody, access, success status, error, and stream rules", () => {
    const base = makeContract({
      operations: [
        baseOperation({
          transport: {
            kind: "http",
            metadata: {
              method: "POST",
              path: "/items",
              response: "binary",
              contentType: "text/csv; charset=utf-8",
              contentTypes: ["text/csv; charset=utf-8", "application/pdf"],
              queryParsing: "strict",
              requestBody: {
                mode: "raw",
                maxBytes: 1000,
                contentTypes: ["application/octet-stream", "text/plain"],
              },
            },
          },
          success: [
            { status: 200, vendor: "zod", jsonSchema: { type: "string", format: "binary" } },
            { status: 201, vendor: "zod", jsonSchema: { type: "string", format: "binary" } },
          ],
          errors: [
            {
              code: "RATE_LIMITED",
              status: 429,
              message: "Slow down",
              headers: ["Retry-After"],
              details: {
                vendor: "zod",
                jsonSchema: { type: "object", properties: { waitMs: { type: "number" } } },
              },
            },
            { code: "OLD_ERROR", status: 409, message: "Old" },
          ],
          access: { kind: "permissions", mode: "all", permissions: ["items:read", "items:write"] },
          response: {
            mode: "stream",
            framing: "sse",
            frame: {
              vendor: "zod",
              jsonSchema: { type: "object", properties: { tick: { type: "number" } } },
            },
            terminal: {
              vendor: "zod",
              jsonSchema: { type: "object", properties: { done: { type: "boolean" } } },
            },
            limits: { heartbeatMs: 1000, maxDurationMs: 5000, maxFrames: 10 },
          },
        }),
      ],
    });

    const compatible = makeContract({
      operations: [
        baseOperation({
          transport: {
            kind: "http",
            metadata: {
              method: "POST",
              path: "/items",
              response: "binary",
              contentType: "text/csv; charset=utf-8",
              queryParsing: "strict",
              requestBody: {
                mode: "raw",
                maxBytes: 2000,
                contentTypes: ["application/octet-stream", "text/plain", "application/pdf"],
              },
            },
          },
          success: [
            { status: 200, vendor: "zod", jsonSchema: { type: "string", format: "binary" } },
          ],
          errors: [
            {
              code: "RATE_LIMITED",
              status: 429,
              message: "Slow down",
              headers: ["Retry-After", "X-Rate-Scope"],
              details: {
                vendor: "zod",
                jsonSchema: {
                  type: "object",
                  properties: { waitMs: { type: "number" }, scope: { type: "string" } },
                },
              },
            },
          ],
          access: { kind: "permissions", mode: "any", permissions: ["items:read"] },
          response: {
            mode: "stream",
            framing: "sse",
            frame: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { tick: { type: "number" }, label: { type: "string" } },
              },
            },
            terminal: {
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { done: { type: "boolean" }, total: { type: "number" } },
              },
            },
            limits: { heartbeatMs: 500, maxDurationMs: 10000, maxFrames: 20 },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(base, compatible).compatible).toBe(true);

    const breaking = makeContract({
      operations: [
        baseOperation({
          transport: {
            kind: "http",
            metadata: {
              method: "PUT",
              path: "/items/v2",
              response: "json",
              contentType: "application/json",
              queryParsing: "first-value",
              requestBody: {
                mode: "raw",
                maxBytes: 500,
                contentTypes: ["application/octet-stream"],
              },
            },
          },
          success: [{ status: 202, vendor: "zod", jsonSchema: { type: "object" } }],
          errors: [
            { code: "RATE_LIMITED", status: 503, message: "Down" },
            { code: "NEW_ERROR", status: 418, message: "New" },
          ],
          access: { kind: "system" },
          response: {
            mode: "stream",
            framing: "ndjson" as "sse",
            frame: {
              vendor: "zod",
              jsonSchema: { type: "object", properties: { tick: { type: "string" } } },
            },
            limits: { heartbeatMs: 2000, maxDurationMs: 2000, maxFrames: 5 },
          },
        }),
      ],
    });
    const breakReport = checkContractCompatibility(base, breaking);
    expect(breakReport.compatible).toBe(false);
    const codes = new Set(breakReport.breaking.map((c) => c.code));
    expect(codes).toContain("SHIP_COMPAT_TRANSPORT_CHANGED");
    expect(codes).toContain("SHIP_COMPAT_ACCESS_TIGHTENED");
    expect(codes).toContain("SHIP_COMPAT_SUCCESS_STATUS_REMOVED");
    expect(codes).toContain("SHIP_COMPAT_SUCCESS_STATUS_ADDED");
    expect(codes).toContain("SHIP_COMPAT_ERROR_STATUS_CHANGED");
    expect(codes).toContain("SHIP_COMPAT_ERROR_HEADER_REMOVED");
    expect(codes).toContain("SHIP_COMPAT_ERROR_DETAILS_REMOVED");
    expect(codes).toContain("SHIP_COMPAT_ERROR_ADDED");
    expect(codes).toContain("SHIP_COMPAT_STREAM_CHANGED");
  });

  it("checks JSON requestBody policy toggles, access relations, and transport switches", () => {
    const base = makeContract({
      operations: [
        baseOperation({
          access: { kind: "authenticated" },
          transport: {
            kind: "http",
            metadata: {
              method: "POST",
              path: "/json",
              response: "json",
              contentType: "application/json",
              requestBody: {
                mode: "json",
                onNonJsonContentType: "ignore",
                onInvalidJson: "reject",
              },
            },
          },
        }),
      ],
    });
    const next = makeContract({
      operations: [
        baseOperation({
          access: { kind: "public" },
          transport: {
            kind: "http",
            metadata: {
              method: "POST",
              path: "/json",
              response: "json",
              contentType: "application/json",
              requestBody: {
                mode: "json",
                maxBytes: 1024,
                onNonJsonContentType: "reject",
                onInvalidJson: "ignore",
              },
            },
          },
        }),
      ],
    });
    const report = checkContractCompatibility(base, next);
    expect(report.compatible).toBe(false);
    expect(report.additive.map((c) => c.code)).toContain("SHIP_COMPAT_ACCESS_RELAXED");
    expect(report.additive.map((c) => c.code)).toContain("SHIP_COMPAT_TRANSPORT_WIDENED");
    expect(report.breaking.map((c) => c.code)).toContain("SHIP_COMPAT_TRANSPORT_CHANGED");

    const modeSwitch = makeContract({
      operations: [baseOperation({ transport: { kind: "direct" } })],
    });
    expect(checkContractCompatibility(base, modeSwitch).compatible).toBe(false);
    expect(
      checkContractCompatibility(
        makeContract({ operations: [baseOperation({ transport: undefined })] }),
        base,
      ).compatible,
    ).toBe(false);
  });

  it("checks channel and attachment compatibility", () => {
    const base = makeContract({
      channels: {
        "accounts.events": {
          scope: "tenant",
          presence: false,
          payload: {
            vendor: "zod",
            jsonSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
          },
        },
        "legacy.channel": {
          scope: "actor",
          presence: true,
          payload: { vendor: "zod", jsonSchema: { type: "object" } },
        },
      },
      attachments: {
        "accounts.avatar": {
          cardinality: "single",
          visibility: "private",
          contentTypes: ["image/png"],
          maxBytes: 1024,
          maxCount: 1,
          variants: ["thumb"],
        },
        "legacy.file": {
          cardinality: "many",
          visibility: "public",
          contentTypes: ["application/pdf"],
          maxBytes: 4096,
          maxCount: 5,
          variants: [],
        },
      },
    });
    const additive = makeContract({
      channels: {
        "accounts.events": {
          scope: "tenant",
          presence: true,
          payload: {
            vendor: "zod",
            jsonSchema: {
              type: "object",
              properties: { id: { type: "string" }, kind: { type: "string" } },
              required: ["id"],
            },
          },
        },
        "legacy.channel": {
          scope: "actor",
          presence: true,
          payload: { vendor: "zod", jsonSchema: { type: "object" } },
        },
        "audit.events": {
          scope: "actor",
          presence: false,
          payload: { vendor: "zod", jsonSchema: { type: "object" } },
        },
      },
      attachments: {
        "accounts.avatar": {
          cardinality: "single",
          visibility: "private",
          contentTypes: ["image/png", "image/webp"],
          maxBytes: 2048,
          maxCount: 2,
          variants: ["thumb", "large"],
        },
        "legacy.file": {
          cardinality: "many",
          visibility: "public",
          contentTypes: ["application/pdf"],
          maxBytes: 4096,
          maxCount: 5,
          variants: [],
        },
        "audit.export": {
          cardinality: "single",
          visibility: "private",
          contentTypes: ["text/csv"],
          maxBytes: 1024,
          maxCount: 1,
          variants: [],
        },
      },
    });
    const addReport = checkContractCompatibility(base, additive);
    expect(addReport.compatible).toBe(true);
    expect(addReport.additive.map((c) => c.code)).toContain("SHIP_COMPAT_CHANNEL_ADDED");
    expect(addReport.additive.map((c) => c.code)).toContain("SHIP_COMPAT_CHANNEL_WIDENED");
    expect(addReport.additive.map((c) => c.code)).toContain("SHIP_COMPAT_ATTACHMENT_ADDED");
    expect(addReport.additive.map((c) => c.code)).toContain("SHIP_COMPAT_ATTACHMENT_WIDENED");

    const breaking = makeContract({
      channels: {
        "accounts.events": {
          scope: "actor",
          presence: false,
          payload: { vendor: "zod", jsonSchema: { type: "object", properties: {} } },
        },
      },
      attachments: {
        "accounts.avatar": {
          cardinality: "many",
          visibility: "public",
          contentTypes: ["image/jpeg"],
          maxBytes: 512,
          maxCount: 0,
          variants: [],
        },
      },
    });
    const breakReport = checkContractCompatibility(base, breaking);
    expect(breakReport.compatible).toBe(false);
    const codes = new Set(breakReport.breaking.map((c) => c.code));
    expect(codes).toContain("SHIP_COMPAT_CHANNEL_REMOVED");
    expect(codes).toContain("SHIP_COMPAT_CHANNEL_CHANGED");
    expect(codes).toContain("SHIP_COMPAT_ATTACHMENT_REMOVED");
    expect(codes).toContain("SHIP_COMPAT_ATTACHMENT_CHANGED");
  });

  it("checks enum compatibility against constrained open primitives", () => {
    const inputEnum = makeContract({
      operations: [
        baseOperation({
          input: {
            body: { vendor: "zod", jsonSchema: { enum: ["a", "b"] } },
          },
        }),
      ],
    });
    const inputConstrained = makeContract({
      operations: [
        baseOperation({
          input: {
            body: { vendor: "zod", jsonSchema: { type: "string", minLength: 5 } },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(inputEnum, inputConstrained).compatible).toBe(false);

    const inputSatisfied = makeContract({
      operations: [
        baseOperation({
          input: {
            body: { vendor: "zod", jsonSchema: { type: "string", minLength: 1, maxLength: 3 } },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(inputEnum, inputSatisfied).compatible).toBe(true);

    const outputConstrained = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: { type: "string", minLength: 5 },
            },
          ],
        }),
      ],
    });
    const outputEnum = makeContract({
      operations: [
        baseOperation({
          success: [{ status: 200, vendor: "zod", jsonSchema: { enum: ["a"] } }],
        }),
      ],
    });
    expect(checkContractCompatibility(outputConstrained, outputEnum).compatible).toBe(false);

    const numEnum = makeContract({
      operations: [
        baseOperation({
          input: {
            body: { vendor: "zod", jsonSchema: { enum: [2, 4] } },
          },
        }),
      ],
    });
    const numOpenOk = makeContract({
      operations: [
        baseOperation({
          input: {
            body: {
              vendor: "zod",
              jsonSchema: { type: "number", minimum: 2, maximum: 4, multipleOf: 2 },
            },
          },
        }),
      ],
    });
    const numOpenBad = makeContract({
      operations: [
        baseOperation({
          input: {
            body: { vendor: "zod", jsonSchema: { type: "number", exclusiveMinimum: 2 } },
          },
        }),
      ],
    });
    expect(checkContractCompatibility(numEnum, numOpenOk).compatible).toBe(true);
    expect(checkContractCompatibility(numEnum, numOpenBad).compatible).toBe(false);
  });

  it("checks output additionalProperties transitions and dropped response contentType", () => {
    const recordOutput = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { id: { type: "string" } },
                additionalProperties: { type: "string" },
              },
            },
          ],
        }),
      ],
    });
    const unconstrainedOutput = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { id: { type: "string" } },
              },
            },
          ],
        }),
      ],
    });
    expect(checkContractCompatibility(recordOutput, unconstrainedOutput).compatible).toBe(false);

    const closedOutputBad = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { id: { type: "string" }, count: { type: "number" } },
                additionalProperties: false,
              },
            },
          ],
        }),
      ],
    });
    expect(checkContractCompatibility(recordOutput, closedOutputBad).compatible).toBe(false);

    const closedOutputGood = makeContract({
      operations: [
        baseOperation({
          success: [
            {
              status: 200,
              vendor: "zod",
              jsonSchema: {
                type: "object",
                properties: { id: { type: "string" }, label: { type: "string" } },
                additionalProperties: false,
              },
            },
          ],
        }),
      ],
    });
    const closedReport = checkContractCompatibility(recordOutput, closedOutputGood);
    expect(closedReport.compatible).toBe(true);
    expect(closedReport.additive.map((c) => c.code)).toContain(
      "SHIP_COMPAT_OUTPUT_SCHEMA_NARROWED",
    );

    const openToTyped = checkContractCompatibility(unconstrainedOutput, recordOutput);
    expect(openToTyped.compatible).toBe(true);
    expect(openToTyped.additive.map((c) => c.code)).toContain("SHIP_COMPAT_OUTPUT_SCHEMA_NARROWED");

    const withMedia = makeContract({
      operations: [
        baseOperation({
          transport: {
            kind: "http",
            metadata: { method: "GET", path: "/items", contentType: "application/json" },
          },
        }),
      ],
    });
    const withoutMedia = makeContract({
      operations: [
        baseOperation({
          transport: {
            kind: "http",
            metadata: { method: "GET", path: "/items" },
          },
        }),
      ],
    });
    const mediaReport = checkContractCompatibility(withMedia, withoutMedia);
    expect(mediaReport.compatible).toBe(false);
    expect(mediaReport.breaking.map((c) => c.code)).toContain("SHIP_COMPAT_TRANSPORT_CHANGED");
  });

  it("handles integer schemaVersion, single-perm any/all equivalence, and attachment media normalization", () => {
    expect(() =>
      checkContractCompatibility({ ...makeContract(), schemaVersion: 1.5 }, makeContract()),
    ).toThrow(TypeError);

    const anySingle = makeContract({
      operations: [
        baseOperation({
          access: { kind: "permissions", mode: "any", permissions: ["items:read"] },
        }),
      ],
    });
    const allSingle = makeContract({
      operations: [
        baseOperation({
          access: { kind: "permissions", mode: "all", permissions: ["items:read"] },
        }),
      ],
    });
    expect(checkContractCompatibility(anySingle, allSingle)).toMatchObject({
      compatible: true,
      breaking: [],
      additive: [],
    });

    const baseAtt = makeContract({
      attachments: {
        "docs.file": {
          cardinality: "single",
          visibility: "private",
          contentTypes: ["Image/PNG; charset=utf-8"],
          maxBytes: 1024,
          maxCount: 1,
          variants: [],
        },
      },
    });
    const nextAtt = makeContract({
      attachments: {
        "docs.file": {
          cardinality: "single",
          visibility: "private",
          contentTypes: ["image/png"],
          maxBytes: 1024,
          maxCount: 1,
          variants: [],
        },
      },
    });
    expect(checkContractCompatibility(baseAtt, nextAtt)).toMatchObject({
      compatible: true,
      breaking: [],
      additive: [],
    });
  });
});

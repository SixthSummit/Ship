import { cacheBackendDependency, cacheExtension, cacheOperation } from "@sixthsummit/ship-cache";
import {
  createExecutor,
  defineApp,
  defineModule,
  defineOperation,
  defineOutbox,
  defineOutboxDispatcher,
  effectDependency,
  idempotencyStoreDependency,
  type OperationTransactionDeclaration,
  operationError,
  outboxIntent,
  publicAccess,
  type RuntimeSchema,
  type UnitOfWork,
  unitOfWorkDependency,
  valueProvider,
} from "@sixthsummit/ship-core";
import { http } from "@sixthsummit/ship-hono";
import {
  channelPublisherProvider,
  defineChannel,
  moduleChannels,
  operationPublishes,
  type RealtimePublishBackend,
  realtimeExtension,
} from "@sixthsummit/ship-realtime";
import {
  defineRichText,
  defineRichTextExtension,
  moduleRichText,
  type RichTextCapability,
  richTextExtension,
} from "@sixthsummit/ship-rich-text";
import {
  type AttachmentCapability,
  defineAttachment,
  moduleAttachments,
  operationAttachments,
  STORAGE_MODULE_ID,
  storageExtension,
} from "@sixthsummit/ship-storage";
import { createInMemoryCacheBackend } from "@sixthsummit/ship-testing/cache";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createHttpOperationClient } from "./client.js";
import { projectOpenApi } from "./openapi.js";
import { fingerprintClientContract, projectClientContract } from "./project.js";
import {
  ContractProjectionError,
  contractSchema,
  isoDateString,
  isoDateTimeCodec,
  isoDateTimeString,
  wireSchema,
} from "./schema.js";

describe("projectClientContract", () => {
  it("projects a deterministic, immutable, handler-free client contract", () => {
    const operation = defineOperation({
      id: "accounts.read",
      transport: http.get("/accounts/:accountId"),
      input: { params: z.object({ accountId: z.string().uuid() }) },
      output: { 200: z.object({ accountId: z.string().uuid(), name: z.string() }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: ({ input }) => ({ accountId: input.params.accountId, name: "Ada" }),
    });
    const module = defineModule({
      id: "accounts",
      operations: [operation],
      providers: [],
      imports: [],
      exports: [],
    });
    const app = defineApp({ id: "contract-fixture", modules: [module] });

    const first = projectClientContract(app);
    const second = projectClientContract(app);

    expect(first).toEqual(second);
    // The contract stores no digest of itself; tooling computes one on demand.
    expect(first.fingerprint).toBeUndefined();
    expect(Object.hasOwn(first, "fingerprint")).toBe(false);
    expect(fingerprintClientContract(first)).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(fingerprintClientContract(first)).toBe(fingerprintClientContract(second));
    expect(first.operations[0]).toMatchObject({
      id: "accounts.read",
      input: {
        params: {
          vendor: "zod",
          jsonSchema: { type: "object", required: ["accountId"] },
        },
      },
      success: [{ status: 200, vendor: "zod" }],
      access: { kind: "public" },
      transport: {
        kind: "http",
        binding: "GET /accounts/:accountId",
      },
    });
    expect(JSON.stringify(first)).not.toContain("handler");
    expect(JSON.stringify(first)).not.toContain("dependencies");
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.operations[0].input.params.jsonSchema)).toBe(true);
  });

  it("produces the same contract when module declaration order changes", () => {
    const alpha = moduleWithOperation("alpha.read", "/alpha");
    const beta = moduleWithOperation("beta.read", "/beta");
    const forward = projectClientContract(defineApp({ id: "ordered", modules: [alpha, beta] }));
    const reversed = projectClientContract(defineApp({ id: "ordered", modules: [beta, alpha] }));

    expect(reversed).toEqual(forward);
    expect(fingerprintClientContract(reversed)).toBe(fingerprintClientContract(forward));
  });

  it("changes the computed fingerprint when a wire contract changes", () => {
    const first = projectClientContract(
      defineApp({ id: "fingerprint", modules: [moduleWithOperation("alpha.read", "/alpha")] }),
    );
    const second = projectClientContract(
      defineApp({ id: "fingerprint", modules: [moduleWithOperation("alpha.read", "/alpha-v2")] }),
    );

    expect(fingerprintClientContract(second)).not.toBe(fingerprintClientContract(first));
  });

  it("computes the same fingerprint for a contract that still stores its legacy digest", () => {
    const contract = projectClientContract(
      defineApp({ id: "fingerprint", modules: [moduleWithOperation("alpha.read", "/alpha")] }),
    );
    const digest = fingerprintClientContract(contract);
    // A file committed by an older projector carries the digest as a field;
    // the field never participates in the hash, so both shapes agree.
    expect(fingerprintClientContract({ ...contract, fingerprint: digest })).toBe(digest);
    expect(
      fingerprintClientContract({ ...contract, fingerprint: `sha256:${"0".repeat(64)}` }),
    ).toBe(digest);
    // Key order in the loaded JSON does not matter either.
    const { operations, appId, schemaVersion, ...rest } = contract;
    expect(fingerprintClientContract({ operations, ...rest, appId, schemaVersion })).toBe(digest);
  });

  it("rejects schemas that have no safe projection with a stable location", () => {
    const unsupported = standardSchema("custom", (value) => ({ value }));
    const operation = defineOperation({
      id: "custom.read",
      transport: http.get("/custom"),
      input: {},
      output: { 200: unsupported },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => "ok",
    });
    const app = defineApp({
      id: "unsupported",
      modules: [
        defineModule({
          id: "custom",
          operations: [operation],
          providers: [],
          imports: [],
          exports: [],
        }),
      ],
    });

    expect(() => projectClientContract(app)).toThrowError(
      expect.objectContaining({
        name: "ContractProjectionError",
        code: "SHIP_CONTRACT_SCHEMA_UNSUPPORTED",
        operationId: "custom.read",
        path: "output.200",
      }),
    );
  });

  it("projects idempotency windows and framework outbox operations", () => {
    const store = idempotencyStoreDependency("platform.idempotency");
    const notifier = effectDependency<{ send(): Promise<void> }>("mail.notifier", {
      delivery: "immediate",
    });
    const outbox = defineOutbox({
      id: "mail.outbox",
      intents: {
        send: outboxIntent({ payload: z.object({}), effect: notifier, perform: () => undefined }),
      },
    });
    const dispatcher = defineOutboxDispatcher(outbox, {
      batchSize: 1,
      lease: { ms: 1 },
      retry: { attempts: 1, backoff: { initialMs: 0 } },
      deadLetter: true,
    });
    const operation = defineOperation({
      id: "mail.send",
      transport: http.post("/mail"),
      input: { body: z.object({ key: z.string() }) },
      output: { 200: z.object({ ok: z.literal(true) }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      idempotency: { key: (input) => input.body.key, windowMs: 5_000, store },
      handler: () => ({ ok: true as const }),
    });
    const contract = projectClientContract(
      defineApp({
        id: "idempotent",
        modules: [
          defineModule({
            id: "mail",
            operations: [operation, ...dispatcher.operations],
            providers: [
              valueProvider(store, { kind: "ship.idempotency-store" } as never),
              valueProvider(outbox.writer, { kind: "ship.outbox-backend" } as never),
              valueProvider(notifier, { send: async () => undefined }),
            ],
            imports: [],
            exports: [],
          }),
        ],
      }),
    );
    const byId = Object.fromEntries(contract.operations.map((item) => [item.id, item]));

    expect(byId["mail.send"]).toMatchObject({ idempotency: { windowMs: 5_000 } });
    expect(byId["mail.outbox.dispatch"]).toMatchObject({
      access: { kind: "system" },
      success: [
        {
          status: 200,
          vendor: "ship",
          jsonSchema: {
            type: "object",
            required: ["batchSize", "claimed", "completed", "deadLettered", "retried"],
          },
        },
      ],
    });
    expect(byId["mail.outbox.retry"]).toMatchObject({
      access: { kind: "permissions", permissions: ["ship.outbox:manage"] },
      input: { body: { vendor: "ship", jsonSchema: { required: ["recordId"] } } },
      errors: [{ code: "OUTBOX_RECORD_NOT_FOUND", status: 404 }],
    });
  });

  it("accepts explicit JSON Schema and codec metadata for non-JSON runtime values", () => {
    const dateSchema = contractSchema(z.date(), {
      jsonSchema: { type: "string", format: "date-time" },
      codec: "date.iso",
    });
    const operation = defineOperation({
      id: "clock.read",
      transport: http.get("/clock"),
      input: {},
      output: { 200: dateSchema },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => new Date("2026-09-04T00:00:00.000Z"),
    });
    const contract = projectClientContract(
      defineApp({
        id: "codec",
        modules: [
          defineModule({
            id: "clock",
            operations: [operation],
            providers: [],
            imports: [],
            exports: [],
          }),
        ],
      }),
    );

    expect(contract.operations[0].success[0]).toMatchObject({
      codec: "date.iso",
      jsonSchema: { type: "string", format: "date-time" },
    });
  });

  it("projects the wire input before Zod defaults and transforms", () => {
    const query = z.object({
      limit: z.string().regex(/^\d+$/u).default("50").transform(Number),
      unassigned: z
        .enum(["true", "false"])
        .optional()
        .transform((value) => value === "true"),
    });
    const operation = defineOperation({
      id: "leads.list",
      transport: http.get("/leads"),
      input: { query },
      output: { 200: z.object({ total: z.number() }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: ({ input }) => ({ total: input.query.limit }),
    });
    const contract = projectClientContract(
      defineApp({
        id: "normalized-input",
        modules: [
          defineModule({
            id: "leads",
            operations: [operation],
            providers: [],
            imports: [],
            exports: [],
          }),
        ],
      }),
    );

    expect(contract.operations[0].input.query.jsonSchema).toMatchObject({
      type: "object",
      properties: {
        limit: { type: "string", default: "50", pattern: "^\\d+$" },
        unassigned: { type: "string", enum: ["true", "false"] },
      },
    });
  });

  it.each([
    204, 205,
  ] as const)("projects %s and binary representations without pretending they are JSON", (status) => {
    const clear = defineOperation({
      id: "files.clear",
      transport: http.delete("/files"),
      input: {},
      output: { [status]: z.undefined() },
      successStatus: status,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => undefined,
    });
    const download = defineOperation({
      id: "files.download",
      transport: http.get("/files/archive", { response: "binary" }),
      input: {},
      output: { 200: z.instanceof(Uint8Array) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => new Uint8Array(),
    });
    const contract = projectClientContract(
      defineApp({
        id: "representations",
        modules: [
          defineModule({
            id: "files",
            operations: [clear, download],
            providers: [],
            imports: [],
            exports: [],
          }),
        ],
      }),
    );

    expect(contract.operations[0].success[0].jsonSchema).toEqual({});
    expect(contract.operations[1].success[0].jsonSchema).toEqual({
      format: "binary",
      type: "string",
    });
  });

  it("validates explicit codec ids and JSON metadata", () => {
    expect(() =>
      contractSchema(z.string(), { jsonSchema: { type: "string" }, codec: "Date ISO" }),
    ).toThrowError(
      expect.objectContaining<Partial<ContractProjectionError>>({
        code: "SHIP_CONTRACT_CODEC_INVALID",
      }),
    );
    expect(() =>
      contractSchema(z.string(), {
        jsonSchema: { type: "number", maximum: Number.POSITIVE_INFINITY },
      }),
    ).toThrow("finite");
    expect(() => contractSchema({} as never, { jsonSchema: {} })).toThrowError(
      expect.objectContaining<Partial<ContractProjectionError>>({
        code: "SHIP_CONTRACT_SCHEMA_INVALID",
      }),
    );
  });
});

describe("projectClientContract channels", () => {
  const backend: RealtimePublishBackend = {
    kind: "ship.realtime-backend",
    id: "fixture",
    publish: async () => undefined,
    health: async () => ({ ok: true, adapter: "fixture" }),
    close: async () => undefined,
  };

  it("projects channels and operation publications without transport detail", () => {
    const activity = defineChannel({
      id: "accounts.activity",
      scope: "actor",
      payload: z.object({ accountId: z.string().uuid() }),
      presence: true,
      coalesce: { windowMs: 10, key: (value) => value.accountId },
      slowSubscriber: "disconnect",
    });
    const board = defineChannel({
      id: "accounts.board",
      scope: "resource",
      payload: contractSchema(
        standardSchema("custom", (value) => ({ value })),
        {
          jsonSchema: { type: "object" },
        },
      ),
      authorizeSubscription: () => true,
    });
    const touch = defineOperation({
      id: "accounts.touch",
      transport: http.post("/accounts/:accountId/touch"),
      input: { params: z.object({ accountId: z.string().uuid() }) },
      output: { 202: z.object({ accepted: z.literal(true) }) },
      successStatus: 202,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: { activity: activity.publication },
      extensions: operationPublishes([activity]),
      handler: () => ({ accepted: true as const }),
    });
    const app = defineApp({
      id: "contract-channels",
      modules: [
        defineModule({
          id: "accounts",
          operations: [touch],
          providers: [channelPublisherProvider(activity, backend)],
          imports: [],
          exports: [],
          extensions: moduleChannels([board, activity]),
        }),
      ],
      extensions: [realtimeExtension()],
    });

    const contract = projectClientContract(app);
    expect(Object.keys(contract.channels)).toEqual(["accounts.activity", "accounts.board"]);
    expect(contract.channels["accounts.activity"]).toEqual({
      scope: "actor",
      payload: {
        vendor: "zod",
        jsonSchema: expect.objectContaining({ type: "object", required: ["accountId"] }),
      },
      presence: true,
    });
    expect(contract.channels["accounts.board"]).toEqual({
      scope: "resource",
      payload: { vendor: "custom", jsonSchema: { type: "object" } },
      presence: false,
    });
    expect(contract.operations[0]?.publishes).toEqual(["accounts.activity"]);
    expect(Object.isFrozen(contract.channels["accounts.activity"]?.payload.jsonSchema)).toBe(true);
    const serialized = JSON.stringify(contract);
    for (const forbidden of [
      "coalesce",
      "slowSubscriber",
      "authorizeSubscription",
      "publication",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(serialized).not.toMatch(/room|namespace|socket|ack/iu);
    expect(fingerprintClientContract(projectClientContract(app))).toBe(
      fingerprintClientContract(contract),
    );
  });

  it("reports the channel id when a payload schema cannot be projected", () => {
    const opaque = defineChannel({
      id: "accounts.opaque",
      scope: "actor",
      payload: standardSchema("custom", (value) => ({ value })),
    });
    const app = defineApp({
      id: "contract-channels",
      modules: [
        defineModule({
          id: "accounts",
          operations: [],
          providers: [],
          imports: [],
          exports: [],
          extensions: moduleChannels([opaque]),
        }),
      ],
      extensions: [realtimeExtension()],
    });
    let caught: unknown;
    try {
      projectClientContract(app);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ContractProjectionError);
    expect(caught).toMatchObject({ channelId: "accounts.opaque", path: "payload" });
    expect((caught as ContractProjectionError).operationId).toBeUndefined();
  });
});

function moduleWithOperation(id: `${string}.read`, path: `/${string}`) {
  const operation = defineOperation({
    id,
    transport: http.get(path),
    input: {},
    output: { 200: z.object({ ok: z.literal(true) }) },
    successStatus: 200,
    errors: [],
    access: publicAccess(),
    transaction: "none",
    dependencies: {},
    handler: () => ({ ok: true as const }),
  });
  return defineModule({
    id: id.split(".", 1)[0],
    operations: [operation],
    providers: [],
    imports: [],
    exports: [],
  });
}

function standardSchema(
  vendor: string,
  validate: RuntimeSchema["~standard"]["validate"],
): RuntimeSchema {
  return { "~standard": { version: 1, vendor, validate } };
}

describe("projectClientContract cache policy", () => {
  it("projects the declared cache policy and the tags a write invalidates", () => {
    const cacheToken = cacheBackendDependency("platform.cache");
    const read = defineOperation({
      id: "accounts.summary",
      transport: http.get("/accounts/summary"),
      input: {},
      output: { 200: z.object({ total: z.number() }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: { cache: cacheToken },
      extensions: cacheOperation({ cache: { ttlMs: 20_000, scope: "public", tags: ["accounts"] } }),
      handler: () => ({ total: 1 }),
    });
    const app = defineApp({
      id: "contract-fixture",
      modules: [
        defineModule({
          id: "accounts",
          operations: [read],
          providers: [valueProvider(cacheToken, createInMemoryCacheBackend())],
          imports: [],
          exports: [],
        }),
      ],
      extensions: [cacheExtension()],
    });

    const contract = projectClientContract(app);
    expect(contract.operations[0]?.cache).toEqual({
      ttlMs: 20_000,
      scope: "public",
      tags: ["accounts"],
      cacheControl: "public, max-age=20",
    });
  });

  it("omits cache metadata for an operation that declares none", () => {
    const read = defineOperation({
      id: "accounts.read",
      transport: http.get("/accounts"),
      input: {},
      output: { 200: z.object({ total: z.number() }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => ({ total: 1 }),
    });
    const app = defineApp({
      id: "contract-fixture",
      modules: [
        defineModule({
          id: "accounts",
          operations: [read],
          providers: [],
          imports: [],
          exports: [],
        }),
      ],
    });
    expect(projectClientContract(app).operations[0]).not.toHaveProperty("cache");
  });
});

describe("projectClientContract attachments", () => {
  it("projects the upload policy of declared attachments without provider detail", () => {
    const photo = defineAttachment({
      id: "gallery.photo",
      cardinality: "many",
      contentTypes: ["image/png", "image/jpeg"],
      maxBytes: 5_000_000,
      visibility: "private",
      maxCount: 12,
      variants: { thumb: { width: 200, height: 200, fit: "cover", format: "webp" } },
    });
    const capability: AttachmentCapability = {
      kind: "ship.attachment-capability",
      attachmentId: photo.id,
      withScope: () => {
        throw new Error("unused");
      },
    };
    const add = defineOperation({
      id: "gallery.add",
      transport: http.post("/gallery/:ownerId/photos"),
      input: {
        params: z.object({ ownerId: z.string() }),
        body: z.object({ objectId: z.string().uuid() }),
      },
      output: { 201: z.object({ attached: z.literal(true) }) },
      successStatus: 201,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: { photos: photo.binding },
      extensions: operationAttachments([photo]),
      handler: () => ({ attached: true as const }),
    });
    const app = defineApp({
      id: "contract-attachments",
      modules: [
        defineModule({
          id: "gallery",
          operations: [add],
          providers: [],
          imports: [STORAGE_MODULE_ID],
          exports: [],
          extensions: moduleAttachments([photo]),
        }),
        defineModule({
          id: STORAGE_MODULE_ID,
          operations: [],
          providers: [valueProvider(photo.binding, capability)],
          imports: [],
          exports: [photo.binding],
        }),
      ],
      extensions: [storageExtension()],
    });

    const contract = projectClientContract(app);
    expect(contract.attachments).toEqual({
      "gallery.photo": {
        cardinality: "many",
        contentTypes: ["image/jpeg", "image/png"],
        maxBytes: 5_000_000,
        visibility: "private",
        maxCount: 12,
        variants: ["thumb"],
      },
    });
    expect(contract.operations[0]?.attachments).toEqual(["gallery.photo"]);
    const serialized = JSON.stringify(contract);
    for (const forbidden of ["providerId", "intentTtlMs", "gallery.photo.attachment", "disk"]) {
      expect(serialized).not.toContain(forbidden);
    }
    const withoutAttachments = projectClientContract(
      defineApp({
        id: "contract-attachments",
        modules: [
          defineModule({ id: "gallery", operations: [], providers: [], imports: [], exports: [] }),
        ],
      }),
    );
    expect(withoutAttachments.attachments).toEqual({});
    expect(fingerprintClientContract(withoutAttachments)).not.toBe(
      fingerprintClientContract(contract),
    );
  });
});

describe("projectClientContract rich text", () => {
  it("projects the schema version, attachment, limits and extension specs without renderers", () => {
    const image = defineAttachment({
      id: "documents.image",
      cardinality: "many",
      contentTypes: ["image/png"],
      maxBytes: 1_000_000,
      visibility: "private",
    });
    const mergeField = defineRichTextExtension({
      name: "merge-field",
      nodes: {
        mergeField: {
          spec: {
            group: "inline",
            atom: true,
            attrs: { key: { type: "string", required: true, maxLength: 64 } },
          },
          renderHtml: () => "<span>SERVER_ONLY_HTML</span>",
          renderText: () => "SERVER_ONLY_TEXT",
        },
      },
    });
    const body = defineRichText({
      id: "documents.body",
      attachment: image,
      extensions: [mergeField],
      maxBytes: 1024,
    });
    const capability: RichTextCapability = {
      kind: "ship.rich-text-capability",
      fieldId: body.id,
      attachmentId: image.id,
      withScope: () => {
        throw new Error("unused");
      },
    };
    const attachmentCapability: AttachmentCapability = {
      kind: "ship.attachment-capability",
      attachmentId: image.id,
      withScope: () => {
        throw new Error("unused");
      },
    };
    const save = defineOperation({
      id: "documents.save",
      transport: http.put("/documents/:id"),
      input: { params: z.object({ id: z.string() }), body: z.object({ document: z.unknown() }) },
      output: { 200: z.object({ saved: z.literal(true) }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: { body: body.binding },
      handler: () => ({ saved: true as const }),
    });
    const app = defineApp({
      id: "contract-rich-text",
      modules: [
        defineModule({
          id: "documents",
          operations: [save],
          providers: [valueProvider(body.binding, capability)],
          imports: [STORAGE_MODULE_ID],
          exports: [],
          extensions: { ...moduleAttachments([image]), ...moduleRichText([body]) },
        }),
        defineModule({
          id: STORAGE_MODULE_ID,
          operations: [],
          providers: [valueProvider(image.binding, attachmentCapability)],
          imports: [],
          exports: [image.binding],
        }),
      ],
      extensions: [storageExtension(), richTextExtension()],
    });

    const contract = projectClientContract(app);
    expect(contract.richText).toEqual({
      "documents.body": {
        schemaVersion: 1,
        attachment: "documents.image",
        maxBytes: 1024,
        maxDepth: 32,
        extensions: [
          {
            name: "merge-field",
            nodes: {
              mergeField: {
                group: "inline",
                atom: true,
                attrs: { key: { type: "string", required: true, maxLength: 64 } },
              },
            },
            marks: {},
          },
        ],
      },
    });
    expect(contract.operations[0]?.richText).toEqual(["documents.body"]);
    const serialized = JSON.stringify(contract);
    for (const forbidden of [
      "SERVER_ONLY",
      "renderHtml",
      "documents.body.rich-text",
      "onInvalid",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    const withoutRichText = projectClientContract(
      defineApp({
        id: "contract-rich-text",
        modules: [
          defineModule({
            id: "documents",
            operations: [],
            providers: [],
            imports: [],
            exports: [],
          }),
        ],
      }),
    );
    expect(withoutRichText.richText).toBeUndefined();
  });
});

describe("projectClientContract transaction policy", () => {
  const transactionToken = unitOfWorkDependency<Record<string, never>>("database.primary");
  const stale = operationError({ code: "ACCOUNT_STALE", status: 409, message: "Account is stale" });
  const unitOfWork: UnitOfWork<Record<string, never>> = {
    kind: "ship.unit-of-work",
    id: "database.primary",
    run: async (_mode, work) => work({}),
  };
  /**
   * Fingerprint of this exact fixture once the transaction declaration left the
   * client contract. Every form of the declaration must hash to this value, so
   * a server-only change to mode, isolation or retry never regenerates a
   * consumer's committed artifacts. Change it only with a deliberate manifest
   * change.
   */
  const PINNED_FINGERPRINT =
    "sha256:313bcf169064f716330604f75b20d7910dac10fc6520531df83e350665c8ace4";

  function app(transaction: OperationTransactionDeclaration) {
    const operation = defineOperation({
      id: "accounts.rename",
      transport: http.post("/accounts/:accountId/rename"),
      input: {
        params: z.object({ accountId: z.string().uuid() }),
        body: z.object({ name: z.string().min(1) }),
      },
      output: { 200: z.object({ accountId: z.string().uuid(), name: z.string() }) },
      successStatus: 200,
      errors: [stale],
      access: publicAccess(),
      transaction: transaction as "write",
      dependencies: { tx: transactionToken },
      handler: ({ input }) => ({ accountId: input.params.accountId, name: input.body.name }),
    });
    return defineApp({
      id: "fingerprint-pin",
      modules: [
        defineModule({
          id: "accounts",
          operations: [operation],
          providers: [valueProvider(transactionToken, unitOfWork)],
          imports: [],
          exports: [],
        }),
      ],
    });
  }

  const policy = {
    mode: "write",
    isolation: "serializable",
    retry: { on: ["serialization", "ACCOUNT_STALE"], attempts: 3 },
  } as const;

  it("keeps every form of the declaration out of the client contract and its fingerprint", () => {
    const string = projectClientContract(app("write"));
    const bare = projectClientContract(app({ mode: "write" }));
    const explicit = projectClientContract(app({ mode: "write", isolation: "read committed" }));
    const declared = projectClientContract(app(policy));
    const isolationOnly = projectClientContract(
      app({ mode: "write", isolation: "repeatable read" }),
    );

    expect(string.operations[0]).not.toHaveProperty("transaction");
    expect(Object.hasOwn(declared.operations[0] as object, "transaction")).toBe(false);
    for (const contract of [bare, explicit, declared, isolationOnly]) {
      // A server-only change to the policy produces no diff in the artifacts.
      expect(contract).toEqual(string);
      expect(fingerprintClientContract(contract)).toBe(fingerprintClientContract(string));
    }
    expect(fingerprintClientContract(string)).toBe(PINNED_FINGERPRINT);
    const serialized = JSON.stringify(declared);
    for (const forbidden of ["transaction", "isolation", "serializable", "retry", "attempts"]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(serialized).not.toContain("handler");
    expect(serialized).not.toContain("dependencies");
  });

  it("keeps the resolved policy on the compiled graph for operators", () => {
    expect(app(policy).graph.operations[0]?.transaction).toEqual(policy);
    expect(
      app({ mode: "write", isolation: "repeatable read" }).graph.operations[0]?.transaction,
    ).toEqual({ mode: "write", isolation: "repeatable read" });
    expect(app({ mode: "write" }).graph.operations[0]?.transaction).toBe("write");
    expect(app("read").graph.operations[0]?.transaction).toBe("read");
  });

  it("documents the policy in OpenAPI only when server metadata is requested", () => {
    const options = { title: "Accounts", version: "1.0.0" };
    const clientFacing = projectOpenApi(app(policy), options);
    const operatorFacing = projectOpenApi(app(policy), { ...options, includeServerMetadata: true });
    const path = "/accounts/{accountId}/rename";
    const read = (document: typeof clientFacing) =>
      (document.paths as Record<string, Record<string, Record<string, unknown>>>)[path]?.post;

    expect(JSON.stringify(clientFacing)).not.toContain("x-ship-transaction");
    expect(read(operatorFacing)?.["x-ship-transaction"]).toEqual(policy);
    expect(
      read(projectOpenApi(app("write"), { ...options, includeServerMetadata: true }))?.[
        "x-ship-transaction"
      ],
    ).toBe("write");
    // The document is otherwise identical: the flag adds exactly one extension.
    const { "x-ship-transaction": _policy, ...rest } = read(operatorFacing) ?? {};
    expect(rest).toEqual(read(clientFacing));
    expect(projectOpenApi(app("write"), options)).toEqual(clientFacing);
  });

  it("is accepted by the HTTP operation client without a transaction, with a legacy one, and rejected when malformed", () => {
    const fetch = async () => new Response(null, { status: 204 });
    const projected = projectClientContract(app(policy));
    const withTransaction = (transaction: unknown) =>
      ({
        ...projected,
        operations: [{ ...projected.operations[0], transaction }],
      }) as unknown as typeof projected;

    expect(() =>
      createHttpOperationClient(projected, { baseUrl: "https://api.test", fetch }),
    ).not.toThrow();
    // Contracts committed by older projectors carry the mode string or the
    // resolved policy; both keep loading.
    for (const legacy of [
      "read",
      "write",
      { mode: "write", isolation: "serializable", retry: { on: ["deadlock"], attempts: 2 } },
      { mode: "write", isolation: "repeatable read" },
    ]) {
      expect(() =>
        createHttpOperationClient(withTransaction(legacy), { baseUrl: "https://api.test", fetch }),
      ).not.toThrow();
    }

    for (const malformed of [
      { mode: "write" },
      { mode: "write", isolation: "snapshot" },
      { mode: "write", isolation: "serializable", retry: { on: [], attempts: 2 } },
      { mode: "write", isolation: "serializable", retry: { on: ["deadlock"], attempts: 0 } },
      "ambient",
      null,
    ]) {
      expect(() =>
        createHttpOperationClient(withTransaction(malformed), {
          baseUrl: "https://api.test",
          fetch,
        }),
      ).toThrow(expect.objectContaining({ code: "SHIP_CLIENT_CONTRACT_INVALID" }));
    }
  });
});

describe("composable Zod 4 wire and date helpers", () => {
  const singleOpApp = (operation: ReturnType<typeof defineOperation>) =>
    defineApp({
      id: "wire-helpers",
      modules: [
        defineModule({
          id: "events",
          operations: [operation],
          providers: [],
          imports: [],
          exports: [],
        }),
      ],
    });

  it("projects isoDateTimeString inside objects and combinators and normalizes to UTC ISO", () => {
    const schema = z.object({
      createdAt: isoDateTimeString(),
      updatedAt: isoDateTimeString().optional(),
      deletedAt: isoDateTimeString().nullable(),
      checkpoints: z.array(isoDateTimeString().describe("Checkpoint timestamp")),
    });
    const operation = defineOperation({
      id: "events.read",
      transport: http.get("/events"),
      input: {},
      output: { 200: schema },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => ({
        createdAt: new Date("2026-09-04T12:00:00.000Z"),
        deletedAt: null,
        checkpoints: ["2026-09-04T14:00:00+02:00"],
      }),
    });

    const contract = projectClientContract(singleOpApp(operation));
    expect(contract.operations[0]?.success[0]?.jsonSchema).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["createdAt", "deletedAt", "checkpoints"],
      properties: {
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
        deletedAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
        checkpoints: {
          type: "array",
          items: {
            type: "string",
            format: "date-time",
            description: "Checkpoint timestamp",
          },
        },
      },
    });

    const parsed = schema.parse({
      createdAt: new Date("2026-09-04T12:00:00.000Z"),
      updatedAt: "2026-09-04T14:30:00+02:00",
      deletedAt: null,
      checkpoints: ["2026-09-04T00:00:00Z"],
    });
    expect(parsed).toEqual({
      createdAt: "2026-09-04T12:00:00.000Z",
      updatedAt: "2026-09-04T12:30:00.000Z",
      deletedAt: null,
      checkpoints: ["2026-09-04T00:00:00.000Z"],
    });
    expect(
      schema.safeParse({ createdAt: "not-a-date", deletedAt: null, checkpoints: [] }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ createdAt: new Date("invalid"), deletedAt: null, checkpoints: [] })
        .success,
    ).toBe(false);
  });

  it("projects isoDateTimeCodec on input and isoDateTimeString on output with Date round-trip through executor", async () => {
    const atSchema = isoDateTimeCodec();
    const inputBody = z.object({ scheduledAt: atSchema });
    const outputBody = z.object({ scheduledAt: isoDateTimeString() });
    const operation = defineOperation({
      id: "events.schedule",
      transport: http.post("/events/schedule"),
      input: { body: inputBody },
      output: { 200: outputBody },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: ({ input }) => ({ scheduledAt: input.body.scheduledAt }),
    });

    const app = singleOpApp(operation);
    const contract = projectClientContract(app);
    expect(contract.operations[0]?.input.body?.jsonSchema).toEqual({
      type: "object",
      required: ["scheduledAt"],
      properties: { scheduledAt: { type: "string", format: "date-time" } },
    });
    expect(contract.operations[0]?.success[0]?.jsonSchema).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["scheduledAt"],
      properties: { scheduledAt: { type: "string", format: "date-time" } },
    });

    const decoded = atSchema.decode("2026-09-04T14:00:00+02:00");
    expect(decoded).toBeInstanceOf(Date);
    expect(decoded.toISOString()).toBe("2026-09-04T12:00:00.000Z");
    expect(atSchema.encode(decoded)).toBe("2026-09-04T12:00:00.000Z");

    const result = await createExecutor(app).run("events.schedule", {
      body: { scheduledAt: "2026-09-04T14:00:00+02:00" },
    });
    expect(result).toMatchObject({
      ok: true,
      data: { scheduledAt: "2026-09-04T12:00:00.000Z" },
    });
  });

  it("preserves pre-existing Zod metadata across wireSchema detachment", () => {
    const described = wireSchema(z.date().describe("orig"), {
      type: "string",
      format: "date-time",
    });
    const operation = defineOperation({
      id: "events.meta",
      transport: http.get("/events/meta"),
      input: {},
      output: { 200: z.object({ at: described }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => ({ at: new Date("2026-09-04T12:00:00.000Z") }),
    });
    const contract = projectClientContract(singleOpApp(operation));
    expect(contract.operations[0]?.success[0]?.jsonSchema).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["at"],
      properties: { at: { type: "string", format: "date-time", description: "orig" } },
    });
  });

  it("projects isoDateString and validates real calendar dates", () => {
    const day = isoDateString();
    const operation = defineOperation({
      id: "events.day",
      transport: http.get("/events/day"),
      input: {},
      output: { 200: z.object({ day }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => ({ day: "2026-09-04" }),
    });

    const contract = projectClientContract(singleOpApp(operation));
    expect(contract.operations[0]?.success[0]?.jsonSchema).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["day"],
      properties: { day: { type: "string", format: "date" } },
    });
    expect(day.safeParse("2026-09-04").success).toBe(true);
    expect(day.safeParse("2026-02-30").success).toBe(false);
  });

  it("keeps wireSchema detached so untagged sibling Date or transform fields still fail", () => {
    const sharedDate = z.date();
    const annotatedDate = wireSchema(sharedDate, { type: "string", format: "date-time" });
    const sharedTransform = z.string().transform((value) => value.length);
    const annotatedTransform = wireSchema(sharedTransform, { type: "string" });

    const validOp = defineOperation({
      id: "events.valid",
      transport: http.get("/events/valid"),
      input: {},
      output: {
        200: z.object({
          at: annotatedDate.describe("Event instant").meta({ title: "EventAt" }),
          opt: annotatedDate.optional(),
          nul: annotatedDate.nullable(),
          arr: z.array(annotatedDate),
          len: annotatedTransform,
        }),
      },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => ({
        at: new Date("2026-09-04T12:00:00.000Z"),
        nul: null,
        arr: [],
        len: 3,
      }),
    });
    const projected = projectClientContract(singleOpApp(validOp));
    expect(projected.operations[0]?.success[0]?.jsonSchema).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["at", "nul", "arr", "len"],
      properties: {
        at: {
          type: "string",
          format: "date-time",
          description: "Event instant",
          title: "EventAt",
        },
        opt: { type: "string", format: "date-time" },
        nul: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
        arr: { type: "array", items: { type: "string", format: "date-time" } },
        len: { type: "string" },
      },
    });

    const siblingDateOp = defineOperation({
      id: "events.bad-date",
      transport: http.get("/events/bad-date"),
      input: {},
      output: { 200: z.object({ ok: annotatedDate, bad: sharedDate }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => ({ ok: new Date(), bad: new Date() }),
    });
    expect(() => projectClientContract(singleOpApp(siblingDateOp))).toThrowError(
      expect.objectContaining({
        code: "SHIP_CONTRACT_SCHEMA_UNSUPPORTED",
        operationId: "events.bad-date",
      }),
    );

    const siblingTransformOp = defineOperation({
      id: "events.bad-transform",
      transport: http.get("/events/bad-transform"),
      input: {},
      output: { 200: z.object({ ok: annotatedTransform, bad: sharedTransform }) },
      successStatus: 200,
      errors: [],
      access: publicAccess(),
      transaction: "none",
      dependencies: {},
      handler: () => ({ ok: 1, bad: 1 }),
    });
    expect(() => projectClientContract(singleOpApp(siblingTransformOp))).toThrowError(
      expect.objectContaining({
        code: "SHIP_CONTRACT_SCHEMA_UNSUPPORTED",
        operationId: "events.bad-transform",
      }),
    );
  });

  it("rejects non-Zod schemas and non-JSON metadata passed to wireSchema", () => {
    const foreignSchema: RuntimeSchema = {
      "~standard": {
        version: 1,
        vendor: "foreign",
        validate: (value) => ({ value }),
      },
    };
    expect(() => wireSchema(foreignSchema as never, { type: "string" })).toThrowError(
      expect.objectContaining({ code: "SHIP_CONTRACT_SCHEMA_INVALID" }),
    );
    expect(() =>
      wireSchema(z.string(), { type: "number", maximum: Number.POSITIVE_INFINITY } as never),
    ).toThrowError(expect.objectContaining({ code: "SHIP_CONTRACT_SCHEMA_INVALID" }));
  });
});

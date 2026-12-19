/** Type-level CI contract for the KernelExtension SPI. */
import { z } from "zod";
import { publicAccess } from "./access.js";
import { defineApp } from "./application.js";
import { extensionDependency } from "./dependency.js";
import { defineExtension } from "./extension.js";
import { defineModule } from "./module.js";
import { defineOperation } from "./operation.js";
import { defineProvider, valueProvider } from "./provider.js";

type Assert<TValue extends true> = TValue;
type Equal<TLeft, TRight> =
  (<T>() => T extends TLeft ? 1 : 2) extends <T>() => T extends TRight ? 1 : 2 ? true : false;

interface AuditModuleConfig {
  readonly retentionDays: number;
}
interface AuditOpConfig {
  readonly event: string;
}

const auditExt = defineExtension<
  "acme.audit",
  { readonly auditedIds: readonly string[] },
  AuditModuleConfig,
  AuditOpConfig
>({
  id: "acme.audit",
  collect: (context) => {
    const auditedIds = context.modules.flatMap((module) =>
      module.operations.flatMap((operation) =>
        operation.extensions && Object.hasOwn(operation.extensions, "acme.audit")
          ? [operation.id]
          : [],
      ),
    );
    return { auditedIds };
  },
  validate: ({ state }) => {
    const ids: readonly string[] = state.auditedIds;
    void ids;
  },
  projectGraph: ({ state }) => ({
    app: { count: state.auditedIds.length },
  }),
});

type _extIdIsLiteral = Assert<Equal<typeof auditExt.id, "acme.audit">>;

const inferredStateExt = defineExtension({
  id: "acme.inferred",
  collect: () => ({ count: 1 as number, tag: "v1" as const }),
  validate: ({ state }) => {
    type _stateCount = Assert<Equal<typeof state.count, number>>;
    type _stateTag = Assert<Equal<typeof state.tag, "v1">>;
    void (0 as unknown as _stateCount | _stateTag);
  },
});
void inferredStateExt;

// @ts-expect-error module config must match AuditModuleConfig
auditExt.module({ retentionDays: "30" });
// @ts-expect-error operation config must match AuditOpConfig
auditExt.operation({ event: 42 });

interface RawBackend {
  readonly kind: "raw";
  readonly write: (value: string) => void;
}
interface ScopedWriter {
  readonly kind: "scoped";
  readonly record: (value: string) => void;
}

const auditToken = extensionDependency<RawBackend, ScopedWriter>({
  id: "acme.audit.writer",
  extensionId: "acme.audit",
  role: "writer",
});

const rawBackend: RawBackend = { kind: "raw", write: () => undefined };
const auditProvider = valueProvider(auditToken, rawBackend);
defineProvider({
  token: auditToken,
  dependencies: {},
  lifetime: "singleton",
  // @ts-expect-error provider factory returns ProviderValue (RawBackend), not ResolvedValue
  create: () => ({ kind: "scoped", record: () => undefined }),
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
  extensions: { ...auditExt.operation({ event: "items.created" }) },
  handler: ({ services }) => {
    services.audit.kind satisfies "scoped";
    services.audit.record("ok");
    // @ts-expect-error handler sees ResolvedValue (ScopedWriter), not RawBackend
    services.audit.write("bad");
    return { ok: true };
  },
});

const module = defineModule({
  id: "items",
  operations: [op],
  providers: [auditProvider],
  imports: [],
  exports: [],
  extensions: { ...auditExt.module({ retentionDays: 30 }) },
});

const app = defineApp({
  id: "typecheck-ext",
  modules: [module],
  extensions: [auditExt],
});

type _appExtensionsTuple = Assert<Equal<(typeof app.extensions)[0]["id"], "acme.audit">>;
type _unused = _extIdIsLiteral | _appExtensionsTuple;
void (0 as unknown as _unused);

import type {
  ApplicationDiagnosticSeverity,
  ApplicationGraph,
  CompiledApplication,
} from "./application.js";
import type { DependencyBindings, ExtensionDependencyToken } from "./dependency.js";
import type { OperationFailureResult, OperationSuccessResult } from "./executor.js";
import type { AnyModule } from "./module.js";
import type { AnyOperation, OperationContext } from "./operation.js";
import type { AnyProvider } from "./provider.js";
import type { RuntimeSchema } from "./schema.js";

export const EXTENSION_ID_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/u;
export const EXTENSION_DIAGNOSTIC_CODE_PATTERN = /^[A-Z][A-Z0-9_]+$/u;

const EXTENSION_HOOK_NAMES = [
  "collect",
  "validate",
  "projectGraph",
  "projectContract",
  "bindDependency",
  "wrapExecution",
  "wrapTransaction",
] as const;

export type ExtensionJsonPrimitive = string | number | boolean | null;
export type ExtensionJsonValue =
  | ExtensionJsonPrimitive
  | ExtensionJsonObject
  | readonly ExtensionJsonValue[];
export interface ExtensionJsonObject {
  readonly [key: string]: ExtensionJsonValue;
}

export type ExtensionDeclarations = Readonly<Record<string, unknown>>;

export interface ExtensionDiagnosticInput {
  readonly code: string;
  readonly severity?: ApplicationDiagnosticSeverity;
  readonly message: string;
  readonly hint: string;
  readonly moduleId?: string;
  readonly operationId?: string;
  readonly providerId?: string;
  readonly path?: string;
}

export interface ExtensionCollectContext {
  readonly appId: string;
  readonly modules: readonly AnyModule[];
  readonly modulesById: ReadonlyMap<string, AnyModule>;
  readonly providerOwners: ReadonlyMap<string, AnyModule>;
  readonly operationOwners: ReadonlyMap<string, AnyModule>;
  readonly report: (diagnostic: ExtensionDiagnosticInput) => void;
}

export interface ExtensionValidateContext<TState = unknown> extends ExtensionCollectContext {
  readonly state: TState;
  readonly getExtensionState: <TOtherState = unknown>(
    extensionId: string,
  ) => TOtherState | undefined;
  readonly checkDependencies: (
    module: AnyModule,
    dependencies: DependencyBindings,
    subject: {
      readonly operationId?: string;
      readonly providerId?: string;
      readonly pathPrefix: string;
    },
  ) => void;
}

export interface ExtensionProjectGraphContext<TState = unknown> {
  readonly appId: string;
  readonly modules: readonly AnyModule[];
  readonly modulesById: ReadonlyMap<string, AnyModule>;
  readonly operationById: ReadonlyMap<string, AnyOperation>;
  readonly providerById: ReadonlyMap<string, AnyProvider>;
  readonly state: TState;
  readonly getExtensionState: <TOtherState = unknown>(
    extensionId: string,
  ) => TOtherState | undefined;
}

export interface ExtensionGraphProjection {
  readonly app?: ExtensionJsonValue;
  readonly modules?: Readonly<Record<string, ExtensionJsonValue>>;
  readonly operations?: Readonly<Record<string, ExtensionJsonValue>>;
}

export interface ExtensionProjectedSchema {
  readonly vendor: string;
  readonly jsonSchema: ExtensionJsonObject;
  readonly codec?: string;
}

export interface ExtensionProjectSchemaContext {
  readonly path: string;
  readonly io?: "input" | "output";
  readonly operationId?: string;
  readonly channelId?: string;
}

export interface ExtensionProjectContractContext<TState = unknown> {
  readonly appId: string;
  readonly modules: readonly AnyModule[];
  readonly graph: ApplicationGraph;
  readonly state: TState;
  readonly getExtensionState: <TOtherState = unknown>(
    extensionId: string,
  ) => TOtherState | undefined;
  readonly projectSchema: (
    schema: RuntimeSchema,
    context: ExtensionProjectSchemaContext,
  ) => ExtensionProjectedSchema;
  readonly options: Readonly<Record<string, unknown>>;
}

export interface ExtensionContractProjection {
  readonly app?: ExtensionJsonValue;
  readonly operations?: Readonly<Record<string, ExtensionJsonValue>>;
  readonly excludeOperations?: readonly string[];
}

export interface ExtensionBindDependencyContext<TState = unknown> {
  readonly app: CompiledApplication<string, readonly AnyModule[]>;
  readonly operation: AnyOperation;
  readonly name: string;
  readonly token: ExtensionDependencyToken;
  readonly state: TState;
  readonly getExtensionState: <TOtherState = unknown>(
    extensionId: string,
  ) => TOtherState | undefined;
  readonly scope?: object;
  readonly resolveProvider: (providerId: string) => Promise<unknown>;
}

export interface ExtensionExecutionContext<TState = unknown> {
  readonly app: CompiledApplication<string, readonly AnyModule[]>;
  readonly operation: AnyOperation;
  readonly input: Readonly<Record<string, unknown>>;
  readonly context: OperationContext;
  readonly state: TState;
  readonly getExtensionState: <TOtherState = unknown>(
    extensionId: string,
  ) => TOtherState | undefined;
  readonly resolveProvider: (providerId: string) => Promise<unknown>;
  readonly executorStore: Map<string, unknown>;
}

export interface ExtensionTransactionContext<TState = unknown>
  extends ExtensionExecutionContext<TState> {
  readonly scope: object;
  readonly transactionMode: "read" | "write";
  readonly attempt: number;
}

export interface KernelExtensionDefinition<
  TId extends string = string,
  TState = undefined,
  _TModuleData = unknown,
  _TOperationData = unknown,
> {
  readonly id: TId;
  readonly collect?: (context: ExtensionCollectContext) => TState;
  readonly validate?: (context: ExtensionValidateContext<NoInfer<TState>>) => void;
  readonly projectGraph?: (
    context: ExtensionProjectGraphContext<NoInfer<TState>>,
  ) => ExtensionGraphProjection | undefined;
  readonly projectContract?: (
    context: ExtensionProjectContractContext<NoInfer<TState>>,
  ) => ExtensionContractProjection | undefined;
  readonly bindDependency?: (
    context: ExtensionBindDependencyContext<NoInfer<TState>>,
  ) => unknown | Promise<unknown>;
  readonly wrapExecution?: (
    context: ExtensionExecutionContext<NoInfer<TState>>,
    next: () => Promise<OperationSuccessResult | OperationFailureResult>,
  ) => Promise<OperationSuccessResult | OperationFailureResult>;
  readonly wrapTransaction?: (
    context: ExtensionTransactionContext<NoInfer<TState>>,
    next: () => Promise<OperationSuccessResult>,
  ) => Promise<OperationSuccessResult>;
}

export interface KernelExtension<
  TId extends string = string,
  TState = undefined,
  TModuleData = unknown,
  TOperationData = unknown,
> extends KernelExtensionDefinition<TId, TState, TModuleData, TOperationData> {
  readonly kind: "ship.extension";
  readonly module: (data: TModuleData) => Readonly<Record<TId, TModuleData>>;
  readonly operation: (data: TOperationData) => Readonly<Record<TId, TOperationData>>;
  readonly readModule: (module: AnyModule) => TModuleData | undefined;
  readonly readOperation: (operation: AnyOperation) => TOperationData | undefined;
}

/** Runtime shape accepted by `defineApp` without erasing each extension's typed public interface. */
export interface AnyKernelExtension {
  readonly kind: "ship.extension";
  readonly id: string;
  readonly collect?: (context: ExtensionCollectContext) => unknown;
  readonly validate?: (context: ExtensionValidateContext<never>) => void;
  readonly projectGraph?: (
    context: ExtensionProjectGraphContext<never>,
  ) => ExtensionGraphProjection | undefined;
  readonly projectContract?: (
    context: ExtensionProjectContractContext<never>,
  ) => ExtensionContractProjection | undefined;
  readonly bindDependency?: (
    context: ExtensionBindDependencyContext<never>,
  ) => unknown | Promise<unknown>;
  readonly wrapExecution?: (
    context: ExtensionExecutionContext<never>,
    next: () => Promise<OperationSuccessResult | OperationFailureResult>,
  ) => Promise<OperationSuccessResult | OperationFailureResult>;
  readonly wrapTransaction?: (
    context: ExtensionTransactionContext<never>,
    next: () => Promise<OperationSuccessResult>,
  ) => Promise<OperationSuccessResult>;
  readonly module: (data: never) => Readonly<Record<string, unknown>>;
  readonly operation: (data: never) => Readonly<Record<string, unknown>>;
  readonly readModule: (module: AnyModule) => unknown | undefined;
  readonly readOperation: (operation: AnyOperation) => unknown | undefined;
}

export type ExtensionDefinitionDiagnosticCode =
  | "SHIP_EXTENSION_DEFINITION_INVALID"
  | "SHIP_EXTENSION_ID_INVALID"
  | "SHIP_EXTENSION_HOOK_INVALID";

export class InvalidExtensionDefinitionError extends Error {
  readonly code: ExtensionDefinitionDiagnosticCode;
  readonly extensionId?: string;
  readonly field?: string;

  constructor(
    code: ExtensionDefinitionDiagnosticCode,
    message: string,
    options: { readonly extensionId?: string; readonly field?: string } = {},
  ) {
    super(message);
    this.name = "InvalidExtensionDefinitionError";
    this.code = code;
    this.extensionId = options.extensionId;
    this.field = options.field;
  }
}

export function defineExtension<
  const TId extends string,
  TState = undefined,
  TModuleData = unknown,
  TOperationData = unknown,
>(
  definition: KernelExtensionDefinition<TId, TState, TModuleData, TOperationData>,
): KernelExtension<TId, TState, TModuleData, TOperationData> {
  assertExtensionDefinition(definition);
  const id = definition.id;

  const readFrom = <TValue>(target: {
    readonly extensions?: ExtensionDeclarations;
  }): TValue | undefined => {
    const declarations = target.extensions;
    if (!declarations || !Object.hasOwn(declarations, id)) return undefined;
    return declarations[id] as TValue;
  };

  const extension: KernelExtension<TId, TState, TModuleData, TOperationData> = {
    kind: "ship.extension",
    id,
    ...(definition.collect ? { collect: definition.collect } : {}),
    ...(definition.validate ? { validate: definition.validate } : {}),
    ...(definition.projectGraph ? { projectGraph: definition.projectGraph } : {}),
    ...(definition.projectContract ? { projectContract: definition.projectContract } : {}),
    ...(definition.bindDependency ? { bindDependency: definition.bindDependency } : {}),
    ...(definition.wrapExecution ? { wrapExecution: definition.wrapExecution } : {}),
    ...(definition.wrapTransaction ? { wrapTransaction: definition.wrapTransaction } : {}),
    module: (data: TModuleData) =>
      Object.freeze({ [id]: data }) as Readonly<Record<TId, TModuleData>>,
    operation: (data: TOperationData) =>
      Object.freeze({ [id]: data }) as Readonly<Record<TId, TOperationData>>,
    readModule: (module: AnyModule) => readFrom<TModuleData>(module),
    readOperation: (operation: AnyOperation) => readFrom<TOperationData>(operation),
  };

  return Object.freeze(extension);
}

export function isKernelExtension(value: unknown): value is AnyKernelExtension {
  if (
    typeof value !== "object" ||
    value === null ||
    Reflect.get(value, "kind") !== "ship.extension"
  ) {
    return false;
  }
  const id = Reflect.get(value, "id");
  if (typeof id !== "string" || !EXTENSION_ID_PATTERN.test(id)) return false;
  for (const hook of EXTENSION_HOOK_NAMES) {
    const candidate = Reflect.get(value, hook);
    if (candidate !== undefined && typeof candidate !== "function") return false;
  }
  return (
    typeof Reflect.get(value, "module") === "function" &&
    typeof Reflect.get(value, "operation") === "function" &&
    typeof Reflect.get(value, "readModule") === "function" &&
    typeof Reflect.get(value, "readOperation") === "function"
  );
}

export function isExtensionDeclarations(value: unknown): value is ExtensionDeclarations {
  if (!isPlainObject(value)) return false;
  return Object.keys(value).every((key) => EXTENSION_ID_PATTERN.test(key));
}

export function freezeExtensionDeclarations<T extends ExtensionDeclarations>(value: T): T {
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
  return Object.freeze(Object.fromEntries(entries)) as T;
}

export function cloneExtensionJsonValue(value: unknown): ExtensionJsonValue {
  return cloneJson(value, new WeakSet());
}

function cloneJson(value: unknown, ancestors: WeakSet<object>): ExtensionJsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("extension JSON numbers must be finite");
    return value;
  }
  if (typeof value !== "object") {
    throw new TypeError(`extension JSON value of type ${typeof value} is not JSON-safe`);
  }
  if (ancestors.has(value)) throw new TypeError("extension JSON value contains a cycle");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return Object.freeze(value.map((item) => cloneJson(item, ancestors)));
    }
    if (!isPlainObject(value)) {
      throw new TypeError("extension JSON objects must be plain objects");
    }
    return Object.freeze(
      Object.fromEntries(
        Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, item]) => [key, cloneJson(item, ancestors)]),
      ),
    );
  } finally {
    ancestors.delete(value);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertExtensionDefinition(
  definition: unknown,
): asserts definition is KernelExtensionDefinition {
  if (!isPlainObject(definition)) {
    fail("SHIP_EXTENSION_DEFINITION_INVALID", "extension definition must be a plain object");
  }
  const id = Reflect.get(definition, "id");
  const extensionId = typeof id === "string" ? id : undefined;
  if (!extensionId || !EXTENSION_ID_PATTERN.test(extensionId)) {
    fail(
      "SHIP_EXTENSION_ID_INVALID",
      "extension id must be a lowercase dot-separated identifier",
      extensionId,
      "id",
    );
  }
  for (const hook of EXTENSION_HOOK_NAMES) {
    const candidate = Reflect.get(definition, hook);
    if (candidate !== undefined && typeof candidate !== "function") {
      fail(
        "SHIP_EXTENSION_HOOK_INVALID",
        `extension hook ${JSON.stringify(hook)} must be a function when provided`,
        extensionId,
        hook,
      );
    }
  }
}

function fail(
  code: ExtensionDefinitionDiagnosticCode,
  message: string,
  extensionId?: string,
  field?: string,
): never {
  throw new InvalidExtensionDefinitionError(code, message, { extensionId, field });
}

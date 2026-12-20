import type {
  AnyModule,
  AnyOperation,
  ApplicationDiagnostic,
  ApplicationGraph,
  ExtensionJsonObject,
  KernelExtension,
} from "@sixthsummit/ship-core";
import {
  defineExtension,
  InvalidModuleDefinitionError,
  InvalidOperationDefinitionError,
  OperationExecutionError,
} from "@sixthsummit/ship-core";
import type { AnyAttachment, AttachmentGraphNode } from "./attachment.js";
import {
  checkOperationAttachments,
  collectAttachmentOwners,
  isAttachment,
  isAttachmentCapability,
  isAttachmentDependencyToken,
  moduleAttachmentsOf,
  operationAttachmentsOf,
  projectAttachments,
  STORAGE_EXTENSION_ID,
} from "./attachment.js";

export interface StorageModuleExtensionData<
  TAttachments extends readonly AnyAttachment[] = readonly AnyAttachment[],
> {
  readonly attachments: TAttachments;
}

export interface StorageOperationExtensionData<
  TAttachments extends readonly AnyAttachment[] = readonly AnyAttachment[],
> {
  readonly attachments: TAttachments;
}

/**
 * Returns the `extensions` fragment declaring the managed attachments owned by
 * a module while preserving the literal tuple for contract type projection.
 */
export function moduleAttachments<const TAttachments extends readonly AnyAttachment[]>(
  attachments: TAttachments,
): Readonly<Record<typeof STORAGE_EXTENSION_ID, StorageModuleExtensionData<TAttachments>>> {
  if (!Array.isArray(attachments) || !attachments.every(isAttachment)) {
    throw new InvalidModuleDefinitionError(
      "SHIP_MODULE_ATTACHMENT_INVALID",
      "attachments must contain only defineAttachment() results",
      { field: "attachments" },
    );
  }
  const seen = new Set<string>();
  for (const attachment of attachments) {
    if (seen.has(attachment.id)) {
      throw new InvalidModuleDefinitionError(
        "SHIP_MODULE_ATTACHMENT_DUPLICATE",
        `duplicate module attachment ${JSON.stringify(attachment.id)}`,
        { field: "attachments" },
      );
    }
    seen.add(attachment.id);
  }
  return Object.freeze({
    [STORAGE_EXTENSION_ID]: Object.freeze({
      attachments: Object.freeze([...attachments]) as unknown as TAttachments,
    }),
  });
}

/** Returns the `extensions` fragment declaring the attachments used by an operation. */
export function operationAttachments<const TAttachments extends readonly AnyAttachment[]>(
  attachments: TAttachments,
): Readonly<Record<typeof STORAGE_EXTENSION_ID, StorageOperationExtensionData<TAttachments>>> {
  if (!Array.isArray(attachments) || !attachments.every(isAttachment)) {
    throw new InvalidOperationDefinitionError(
      "SHIP_OPERATION_ATTACHMENT_INVALID",
      "attachments must contain only defineAttachment() results",
      { field: "attachments" },
    );
  }
  const seen = new Set<string>();
  for (const attachment of attachments) {
    if (seen.has(attachment.id)) {
      throw new InvalidOperationDefinitionError(
        "SHIP_OPERATION_ATTACHMENT_DUPLICATE",
        `duplicate operation attachment ${JSON.stringify(attachment.id)}`,
        { field: "attachments" },
      );
    }
    seen.add(attachment.id);
  }
  return Object.freeze({
    [STORAGE_EXTENSION_ID]: Object.freeze({
      attachments: Object.freeze([...attachments]) as unknown as TAttachments,
    }),
  });
}

export function readModuleAttachments(module: AnyModule): readonly AnyAttachment[] {
  return moduleAttachmentsOf(module);
}

export function readOperationAttachments(operation: AnyOperation): readonly AnyAttachment[] {
  return operationAttachmentsOf(operation);
}

export function readStorageGraph(
  graph: Pick<ApplicationGraph, "extensions">,
): readonly AttachmentGraphNode[] {
  const entry = graph.extensions?.[STORAGE_EXTENSION_ID];
  if (typeof entry !== "object" || entry === null) return [];
  const attachments = Reflect.get(entry, "attachments");
  return Array.isArray(attachments) ? (attachments as readonly AttachmentGraphNode[]) : [];
}

/** Composable kernel extension implementing declared managed attachments and transaction-scoped capabilities. */
export function storageExtension(): KernelExtension<
  typeof STORAGE_EXTENSION_ID,
  ReadonlyMap<string, { readonly module: AnyModule; readonly attachment: AnyAttachment }>,
  StorageModuleExtensionData,
  StorageOperationExtensionData
> {
  return defineExtension<
    typeof STORAGE_EXTENSION_ID,
    ReadonlyMap<string, { readonly module: AnyModule; readonly attachment: AnyAttachment }>,
    StorageModuleExtensionData,
    StorageOperationExtensionData
  >({
    id: STORAGE_EXTENSION_ID,
    collect: (context) => {
      const diagnostics: ApplicationDiagnostic[] = [];
      const owners = collectAttachmentOwners(context.appId, context.modules, diagnostics);
      for (const item of diagnostics) context.report(item);
      return owners;
    },
    validate: (context) => {
      const diagnostics: ApplicationDiagnostic[] = [];
      for (const module of context.modules) {
        for (const provider of module.providers) {
          if (isAttachmentDependencyToken(provider.token) && provider.lifetime !== "singleton") {
            context.report({
              code: "SHIP_ATTACHMENT_PROVIDER_LIFETIME_INVALID",
              message: `attachment capability provider ${JSON.stringify(provider.token.id)} must use singleton lifetime`,
              hint: "Bind one capability per attachment; the executor scopes it to each run's transaction.",
              moduleId: module.id,
              providerId: provider.token.id,
              path: "providers.lifetime",
            });
          }
        }
        for (const operation of module.operations) {
          checkOperationAttachments(context.appId, module, operation, context.state, diagnostics);
        }
      }
      for (const item of diagnostics) context.report(item);
    },
    projectGraph: (context) => {
      const attachments = projectAttachments(context.modules);
      const modules: Record<string, ExtensionJsonObject> = {};
      for (const module of context.modules) {
        const owned = moduleAttachmentsOf(module);
        if (owned.length > 0) {
          modules[module.id] = { attachments: owned.map((item) => item.id).sort() };
        }
      }
      const operations: Record<string, ExtensionJsonObject> = {};
      for (const operation of context.operationById.values()) {
        const used = operationAttachmentsOf(operation);
        if (used.length > 0) {
          operations[operation.id] = { attachments: used.map((item) => item.id).sort() };
        }
      }
      if (
        attachments.length === 0 &&
        Object.keys(modules).length === 0 &&
        Object.keys(operations).length === 0
      ) {
        return undefined;
      }
      return {
        ...(attachments.length > 0
          ? { app: { attachments } as unknown as ExtensionJsonObject }
          : {}),
        ...(Object.keys(modules).length > 0 ? { modules } : {}),
        ...(Object.keys(operations).length > 0 ? { operations } : {}),
      };
    },
    projectContract: (context) => {
      const attachments: Record<string, ExtensionJsonObject> = {};
      for (const node of projectAttachments(context.modules)) {
        attachments[node.id] = {
          cardinality: node.cardinality,
          contentTypes: [...node.contentTypes],
          maxBytes: node.maxBytes,
          visibility: node.visibility,
          maxCount: node.maxCount,
          variants: [...node.variants],
        };
      }
      const operations: Record<string, ExtensionJsonObject> = {};
      for (const module of context.modules) {
        for (const operation of module.operations) {
          const used = operationAttachmentsOf(operation);
          if (used.length > 0) {
            operations[operation.id] = { attachments: used.map((item) => item.id).sort() };
          }
        }
      }
      if (Object.keys(attachments).length === 0 && Object.keys(operations).length === 0) {
        return undefined;
      }
      return {
        ...(Object.keys(attachments).length > 0 ? { app: { attachments } } : {}),
        ...(Object.keys(operations).length > 0 ? { operations } : {}),
      };
    },
    bindDependency: async ({ operation, token, scope, resolveProvider }) => {
      const capability = await resolveProvider(token.id);
      const attachmentId = isAttachmentDependencyToken(token) ? token.meta.attachmentId : undefined;
      if (
        !attachmentId ||
        !isAttachmentCapability(capability) ||
        capability.attachmentId !== attachmentId
      ) {
        throw new OperationExecutionError(
          "SHIP_OPERATION_ATTACHMENT_CAPABILITY_INVALID",
          `provider ${JSON.stringify(token.id)} did not create an attachment capability for ${JSON.stringify(attachmentId ?? token.id)}`,
          { operationId: operation.id, providerId: token.id },
        );
      }
      return capability.withScope(scope);
    },
  });
}

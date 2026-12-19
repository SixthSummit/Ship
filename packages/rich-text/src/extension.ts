import type {
  AnyModule,
  AnyOperation,
  ApplicationDiagnostic,
  ApplicationGraph,
  DependencyBindings,
  DependencyToken,
  ExtensionJsonObject,
  KernelExtension,
} from "@sixthsummit/ship-core";
import {
  defineExtension,
  InvalidModuleDefinitionError,
  OperationExecutionError,
} from "@sixthsummit/ship-core";
import type { ScopedAttachmentCapability } from "@sixthsummit/ship-storage";
import type { AnyRichText, RichTextAttrSpec, RichTextGraphNode } from "./rich-text.js";
import {
  checkOperationRichText,
  collectRichTextOwners,
  isRichText,
  isRichTextCapability,
  isRichTextDependencyToken,
  moduleRichTextOf,
  projectRichText,
  RICH_TEXT_EXTENSION_ID,
  richTextBindingsOf,
  richTextForBinding,
} from "./rich-text.js";

export interface RichTextModuleExtensionData<
  TFields extends readonly AnyRichText[] = readonly AnyRichText[],
> {
  readonly richText: TFields;
}

/** Returns the `extensions` fragment declaring the rich text fields owned by a module. */
export function moduleRichText<const TFields extends readonly AnyRichText[]>(
  fields: TFields,
): Readonly<Record<typeof RICH_TEXT_EXTENSION_ID, RichTextModuleExtensionData<TFields>>> {
  if (!Array.isArray(fields) || !fields.every(isRichText)) {
    throw new InvalidModuleDefinitionError(
      "SHIP_MODULE_RICH_TEXT_INVALID",
      "richText must contain only defineRichText() results",
      { field: "richText" },
    );
  }
  const seen = new Set<string>();
  for (const field of fields) {
    if (seen.has(field.id)) {
      throw new InvalidModuleDefinitionError(
        "SHIP_MODULE_RICH_TEXT_DUPLICATE",
        `duplicate module rich text field ${JSON.stringify(field.id)}`,
        { field: "richText" },
      );
    }
    seen.add(field.id);
  }
  return Object.freeze({
    [RICH_TEXT_EXTENSION_ID]: Object.freeze({
      richText: Object.freeze([...fields]) as unknown as TFields,
    }),
  });
}

export function readModuleRichText(module: AnyModule): readonly AnyRichText[] {
  return moduleRichTextOf(module);
}

export function readRichTextGraph(
  graph: Pick<ApplicationGraph, "extensions">,
): readonly RichTextGraphNode[] {
  const entry = graph.extensions?.[RICH_TEXT_EXTENSION_ID];
  if (typeof entry !== "object" || entry === null) return [];
  const fields = Reflect.get(entry, "richText");
  return Array.isArray(fields) ? (fields as readonly RichTextGraphNode[]) : [];
}

interface AttachmentCapabilityLike {
  readonly attachmentId: string;
  readonly withScope: (scope?: object) => ScopedAttachmentCapability;
}

function isAttachmentCapabilityLike(value: unknown): value is AttachmentCapabilityLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "attachmentId") === "string" &&
    typeof Reflect.get(value, "withScope") === "function"
  );
}

/** The attachment bindings a rich text field with embedded objects implies, keyed next to the field binding. */
function embeddedAttachmentBindings(operation: AnyOperation): DependencyBindings {
  const bindings: Record<string, DependencyToken> = {};
  for (const [name, token] of Object.entries(operation.dependencies)) {
    if (!isRichTextDependencyToken(token)) continue;
    const field = richTextForBinding(token);
    if (field?.attachment) bindings[`${name}.attachment`] = field.attachment.binding;
  }
  return bindings;
}

function projectAttrs(
  attrs: Readonly<Record<string, RichTextAttrSpec>>,
): Readonly<Record<string, ExtensionJsonObject>> {
  return Object.fromEntries(
    Object.entries(attrs).map(([name, spec]) => [
      name,
      {
        type: spec.type,
        ...(spec.required !== undefined ? { required: spec.required } : {}),
        ...(spec.nullable !== undefined ? { nullable: spec.nullable } : {}),
        ...(spec.default !== undefined ? { default: spec.default } : {}),
        ...(spec.enum !== undefined ? { enum: [...spec.enum] } : {}),
        ...(spec.maxLength !== undefined ? { maxLength: spec.maxLength } : {}),
      } as ExtensionJsonObject,
    ]),
  );
}

/** Composable kernel extension implementing declared rich text fields and embedded attachment scoping. */
export function richTextExtension(): KernelExtension<
  typeof RICH_TEXT_EXTENSION_ID,
  ReadonlyMap<string, { readonly module: AnyModule; readonly field: AnyRichText }>,
  RichTextModuleExtensionData,
  undefined
> {
  return defineExtension<
    typeof RICH_TEXT_EXTENSION_ID,
    ReadonlyMap<string, { readonly module: AnyModule; readonly field: AnyRichText }>,
    RichTextModuleExtensionData,
    undefined
  >({
    id: RICH_TEXT_EXTENSION_ID,
    collect: (context) => {
      const diagnostics: ApplicationDiagnostic[] = [];
      const owners = collectRichTextOwners(context.appId, context.modules, diagnostics);
      for (const item of diagnostics) context.report(item);
      return owners;
    },
    validate: (context) => {
      const diagnostics: ApplicationDiagnostic[] = [];
      for (const module of context.modules) {
        for (const provider of module.providers) {
          if (isRichTextDependencyToken(provider.token) && provider.lifetime !== "singleton") {
            context.report({
              code: "SHIP_RICH_TEXT_PROVIDER_LIFETIME_INVALID",
              message: `rich text capability provider ${JSON.stringify(provider.token.id)} must use singleton lifetime`,
              hint: "Bind one capability per field; the executor scopes it to each run's transaction.",
              moduleId: module.id,
              providerId: provider.token.id,
              path: "providers.lifetime",
            });
          }
        }
        for (const operation of module.operations) {
          checkOperationRichText(context.appId, module, operation, context.state, diagnostics);
          // A rich text field with embedded objects is scoped by the executor
          // together with its attachment capability, so that capability must be
          // reachable from the binding operation exactly like a direct binding.
          context.checkDependencies(module, embeddedAttachmentBindings(operation), {
            operationId: operation.id,
            pathPrefix: "dependencies",
          });
        }
      }
      for (const item of diagnostics) context.report(item);
    },
    projectGraph: (context) => {
      const richText = projectRichText(context.modules);
      const modules: Record<string, ExtensionJsonObject> = {};
      for (const module of context.modules) {
        const owned = moduleRichTextOf(module);
        if (owned.length > 0) {
          modules[module.id] = { richText: owned.map((field) => field.id).sort() };
        }
      }
      const operations: Record<string, ExtensionJsonObject> = {};
      for (const operation of context.operationById.values()) {
        const bindings = richTextBindingsOf(operation);
        if (bindings.length > 0) {
          operations[operation.id] = { richText: bindings };
        }
      }
      if (
        richText.length === 0 &&
        Object.keys(modules).length === 0 &&
        Object.keys(operations).length === 0
      ) {
        return undefined;
      }
      return {
        ...(richText.length > 0 ? { app: { richText } as unknown as ExtensionJsonObject } : {}),
        ...(Object.keys(modules).length > 0 ? { modules } : {}),
        ...(Object.keys(operations).length > 0 ? { operations } : {}),
      };
    },
    projectContract: (context) => {
      const richText: Record<string, ExtensionJsonObject> = {};
      for (const node of projectRichText(context.modules)) {
        richText[node.id] = {
          schemaVersion: node.schemaVersion,
          ...(node.attachmentId ? { attachment: node.attachmentId } : {}),
          maxBytes: node.maxBytes,
          maxDepth: node.maxDepth,
          extensions: node.extensions.map((extension) => ({
            name: extension.name,
            nodes: Object.fromEntries(
              Object.entries(extension.nodes).map(([name, spec]) => [
                name,
                {
                  group: spec.group,
                  ...(spec.content !== undefined ? { content: spec.content } : {}),
                  ...(spec.atom !== undefined ? { atom: spec.atom } : {}),
                  ...(spec.marks !== undefined ? { marks: spec.marks } : {}),
                  ...(spec.attrs !== undefined ? { attrs: projectAttrs(spec.attrs) } : {}),
                },
              ]),
            ),
            marks: Object.fromEntries(
              Object.entries(extension.marks).map(([name, spec]) => [
                name,
                { ...(spec.attrs !== undefined ? { attrs: projectAttrs(spec.attrs) } : {}) },
              ]),
            ),
          })),
        } as unknown as ExtensionJsonObject;
      }
      const operations: Record<string, ExtensionJsonObject> = {};
      for (const module of context.modules) {
        for (const operation of module.operations) {
          const bindings = richTextBindingsOf(operation);
          if (bindings.length > 0) {
            operations[operation.id] = { richText: bindings };
          }
        }
      }
      if (Object.keys(richText).length === 0 && Object.keys(operations).length === 0) {
        return undefined;
      }
      return {
        ...(Object.keys(richText).length > 0 ? { app: { richText } } : {}),
        ...(Object.keys(operations).length > 0 ? { operations } : {}),
      };
    },
    bindDependency: async ({ operation, token, scope, resolveProvider }) => {
      const capability = await resolveProvider(token.id);
      const fieldId = isRichTextDependencyToken(token) ? token.meta.fieldId : undefined;
      if (!fieldId || !isRichTextCapability(capability) || capability.fieldId !== fieldId) {
        throw new OperationExecutionError(
          "SHIP_OPERATION_RICH_TEXT_CAPABILITY_INVALID",
          `provider ${JSON.stringify(token.id)} did not create a rich text capability for ${JSON.stringify(fieldId ?? token.id)}`,
          { operationId: operation.id, providerId: token.id },
        );
      }
      // Embedded objects are attached and detached through the field's own
      // attachment capability in the same transaction, so purge follows the
      // owning record (ADR-0022).
      let attachments: ScopedAttachmentCapability | undefined;
      if (capability.attachmentId !== undefined) {
        const attachmentProviderId = `${capability.attachmentId}.attachment`;
        const attachmentCapability = await resolveProvider(attachmentProviderId);
        if (
          !isAttachmentCapabilityLike(attachmentCapability) ||
          attachmentCapability.attachmentId !== capability.attachmentId
        ) {
          throw new OperationExecutionError(
            "SHIP_OPERATION_ATTACHMENT_CAPABILITY_INVALID",
            `provider ${JSON.stringify(attachmentProviderId)} did not create an attachment capability for ${JSON.stringify(capability.attachmentId)}`,
            { operationId: operation.id, providerId: attachmentProviderId },
          );
        }
        attachments = attachmentCapability.withScope(scope);
      }
      return capability.withScope(scope, attachments);
    },
  });
}

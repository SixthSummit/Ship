/**
 * `@sixthsummit/ship-rich-text`: declared rich text fields, the versioned
 * allowlist, server-side HTML rendering, plain-text projection, named
 * extensions, `richTextExtension()`, and embedded managed attachments whose
 * purge follows the owning record.
 *
 * Everything is a hand-written walker over the ProseMirror JSON tree: no
 * DOM, no native dependency, Node and edge alike.
 */
export {
  createRichTextCapability,
  type RichTextCapabilityOptions,
  richTextProvider,
} from "./capability.js";
export {
  RICH_TEXT_DOCUMENT_JSON_SCHEMA,
  RICH_TEXT_ISSUE_JSON_SCHEMA,
  richTextDocumentSchema,
  richTextIssuesSchema,
} from "./document-schema.js";
export { RichTextCapabilityError, type RichTextCapabilityErrorCode } from "./errors.js";
export type { RichTextModuleExtensionData } from "./extension.js";
export {
  moduleRichText,
  readModuleRichText,
  readRichTextGraph,
  richTextExtension,
} from "./extension.js";
export { type MigrateRichTextDocumentOptions, migrateRichTextDocument } from "./migrate.js";
export {
  collectRichTextAttachments,
  type RenderRichTextHtmlOptions,
  type RichTextAttachmentRendering,
  renderRichTextHtml,
  renderRichTextText,
} from "./render.js";
export type {
  AnyRichText,
  RichText,
  RichTextAttrSpec,
  RichTextAttrSpecs,
  RichTextAttrs,
  RichTextAttrType,
  RichTextAttrValue,
  RichTextBaseMarkName,
  RichTextBaseNodeName,
  RichTextCapability,
  RichTextDefinition,
  RichTextDefinitionDiagnosticCode,
  RichTextDependencyToken,
  RichTextDocument,
  RichTextExtension,
  RichTextExtensionDefinition,
  RichTextExtensionGraphNode,
  RichTextGraphNode,
  RichTextHtmlContext,
  RichTextInvalidPolicy,
  RichTextIssue,
  RichTextIssueCode,
  RichTextLinkOptions,
  RichTextMark,
  RichTextMarkExtension,
  RichTextMarkSpec,
  RichTextMigration,
  RichTextNode,
  RichTextNodeExtension,
  RichTextNodeSpec,
  RichTextRenderOptions,
  RichTextSanitization,
  RichTextSaved,
  RichTextTextContext,
  RichTextValidation,
  ScopedRichTextCapability,
} from "./rich-text.js";
export {
  DEFAULT_RICH_TEXT_LINK_REL,
  DEFAULT_RICH_TEXT_MAX_BYTES,
  DEFAULT_RICH_TEXT_MAX_DEPTH,
  defineRichText,
  defineRichTextExtension,
  InvalidRichTextDefinitionError,
  isRichText,
  isRichTextCapability,
  isRichTextDependencyToken,
  isRichTextExtension,
  moduleRichTextOf,
  projectRichTextExtensions,
  RICH_TEXT_BASE_MARK_NAMES,
  RICH_TEXT_BASE_NODE_NAMES,
  RICH_TEXT_EXTENSION_ID,
  RICH_TEXT_SCHEMA_VERSION,
  richTextBindingsOf,
  richTextForBinding,
} from "./rich-text.js";
export {
  type CompiledMark,
  type CompiledNode,
  type CompiledRichTextSchema,
  type CompileRichTextSchemaOptions,
  type ContentItem,
  compileRichTextSchema,
  escapeAttribute,
  escapeHtml,
  isAllowedLink,
  RICH_TEXT_LINK_SCHEMES,
  RICH_TEXT_MAX_LINK_LENGTH,
} from "./schema.js";
export {
  emptyDocument,
  type RichTextValidationOptions,
  richTextByteLength,
  sanitizeRichTextDocument,
  validateRichTextDocument,
} from "./validate.js";

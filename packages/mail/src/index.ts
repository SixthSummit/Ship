/**
 * `@sixthsummit/ship-mail`: declared transactional mail delivery on the jobs
 * capability. Owns `defineMailer`, `mailExtension()`, the provider/ledger
 * contracts, delivery, sender facade, non-production interceptor, previews,
 * and adapters.
 *
 * The Resend adapter is a separate subpath (`@sixthsummit/ship-mail/resend`)
 * and the conformance suites live under `@sixthsummit/ship-mail/conformance`.
 */
export type {
  MailDelivery,
  MailDeliveryErrorCode,
  MailDeliveryInput,
  MailDeliveryOptions,
  MailDeliveryOutput,
  MailSendErrorCode,
  MailSender,
  MailSendOptions,
  MailSendResult,
} from "./delivery.js";
export {
  DEFAULT_MAIL_CLAIM_LEASE_MS,
  DEFAULT_MAIL_DELIVERY_ID,
  DEFAULT_MAIL_RETRY,
  defineMailDelivery,
  MailDeliveryError,
  MailSendError,
  mailDeliveryInputSchema,
  mailMessageUnknown,
  mailPayloadInvalid,
  mailRejected,
} from "./delivery.js";
export type { MailModuleExtensionData } from "./extension.js";
export { mailExtension, moduleMailers, readMailGraph, readModuleMailers } from "./extension.js";
export type { AllowlistInterceptorOptions } from "./interceptor.js";
export { allowlistInterceptor, MailInterceptorError } from "./interceptor.js";
export type { LoggedMail, LogMailProvider, LogMailProviderOptions } from "./log.js";
export { logMailProvider } from "./log.js";
export type {
  AnyMailer,
  AnyMailMessage,
  MailEnvelope,
  Mailer,
  MailerDefinition,
  MailerDefinitionDiagnosticCode,
  MailerGraphNode,
  MailInterception,
  MailInterceptor,
  MailLedger,
  MailLedgerClaim,
  MailLedgerClaimResult,
  MailLedgerQuery,
  MailMessageDefinition,
  MailMessageDefinitions,
  MailMessageSchemas,
  MailProvider,
  MailProviderOutcome,
  MailRenderErrorCode,
  MailRendering,
  MailSendRecord,
  MailSendRequest,
  MailSendStatus,
  RenderedMail,
} from "./mail.js";
export {
  collectMailers,
  defineMailer,
  InvalidMailerDefinitionError,
  isMailAddress,
  isMailer,
  isMailInterceptor,
  isMailLedger,
  isMailProvider,
  isMailRendering,
  MAIL_EXTENSION_ID,
  MAIL_LEDGER_ID,
  MAIL_ORIGINAL_TO_HEADER,
  MAIL_PROVIDER_ID,
  MailRenderError,
  mailLedgerDependency,
  mailProviderDependency,
  moduleMailersOf,
  renderMailMessage,
  validateMailPayload,
} from "./mail.js";
export type { InMemoryMailLedger } from "./memory-ledger.js";
export { createInMemoryMailLedger } from "./memory-ledger.js";
export type { MailPreview, MailPreviewOptions } from "./preview.js";
export {
  defineMailPreview,
  MAIL_PREVIEW_PERMISSION,
  MailPreviewError,
  mailPreviewNotFound,
  mailPreviewSampleInvalid,
  mailPreviewSampleMissing,
} from "./preview.js";

/** JSON-only contract types shared by build-time projectors and browser clients. */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject {
  readonly [key: string]: JsonValue;
}
export type JsonSchema = JsonObject;

export interface ProjectedContractSchema {
  readonly vendor: string;
  readonly jsonSchema: JsonSchema;
  readonly codec?: string;
}

export type ClientContractAccess =
  | { readonly kind: "public" }
  | { readonly kind: "optional-identity" }
  | { readonly kind: "authenticated" }
  | { readonly kind: "system" }
  | { readonly kind: "provider"; readonly provider: string }
  | {
      readonly kind: "permissions";
      readonly mode: "all" | "any";
      readonly permissions: readonly string[];
    };

export interface ClientContract {
  readonly schemaVersion: 1;
  readonly appId: string;
  /**
   * Legacy: projectors before `@sixthsummit/ship-contract` 1.6 stored the
   * contract's own SHA-256 here, which made every pair of regenerated
   * contracts conflict on this one line. The field is no longer emitted;
   * `fingerprintClientContract()` from `@sixthsummit/ship-contract/project`
   * computes the same digest on demand. Clients ignore the value and accept
   * both shapes, so already-committed contracts still load.
   */
  readonly fingerprint?: `sha256:${string}`;
  readonly operations: readonly ClientContractOperation[];
  /** Declared realtime channels keyed by id. Carries no transport detail. Absent in pre-realtime manifests. */
  readonly channels?: Readonly<Record<string, ClientContractChannel>>;
  /** Declared managed attachments keyed by id. Carries no provider detail. Absent in pre-storage manifests. */
  readonly attachments?: Readonly<Record<string, ClientContractAttachment>>;
  /**
   * Declared mailers keyed by id, with message names only. Templates, sender
   * addresses and payload schemas never reach the client. Absent when the
   * application declares no mailer, so older manifests keep their fingerprint.
   */
  readonly mailers?: Readonly<Record<string, ClientContractMailer>>;
  /**
   * Declared rich text fields keyed by id: the schema version, the embedded
   * attachment id, the limits and the structural spec of every extension, so
   * an editor builds the same schema the server validates against. Renderers
   * never reach the client. Absent when the application declares none.
   */
  readonly richText?: Readonly<Record<string, ClientContractRichText>>;
  /** JSON-safe projections contributed by registered kernel extensions, keyed by extension id. */
  readonly extensions?: Readonly<Record<string, JsonValue>>;
}

export interface ClientContractRichTextAttr {
  readonly type: "string" | "integer" | "boolean";
  readonly required?: boolean;
  readonly nullable?: boolean;
  readonly default?: string | number | boolean | null;
  readonly enum?: readonly (string | number)[];
  readonly maxLength?: number;
}

export interface ClientContractRichTextNode {
  readonly group: "block" | "inline";
  readonly content?: string;
  readonly atom?: boolean;
  readonly attrs?: Readonly<Record<string, ClientContractRichTextAttr>>;
  readonly marks?: "all" | "none";
}

export interface ClientContractRichTextMark {
  readonly attrs?: Readonly<Record<string, ClientContractRichTextAttr>>;
}

export interface ClientContractRichTextExtension {
  readonly name: string;
  readonly nodes: Readonly<Record<string, ClientContractRichTextNode>>;
  readonly marks: Readonly<Record<string, ClientContractRichTextMark>>;
}

/** What an editor needs to build the field's schema and what it may submit. */
export interface ClientContractRichText {
  readonly schemaVersion: number;
  /** The managed attachment embedded objects are uploaded to; absent for text-only fields. */
  readonly attachment?: string;
  readonly maxBytes: number;
  readonly maxDepth: number;
  readonly extensions: readonly ClientContractRichTextExtension[];
}

/** The upload policy a client validates against before it asks for a signed intent. */
export interface ClientContractAttachment {
  readonly cardinality: "single" | "many";
  readonly contentTypes: readonly string[];
  readonly maxBytes: number;
  readonly visibility: "private" | "public";
  readonly maxCount: number;
  /** Declared variant names; generation is lazy and server-side. */
  readonly variants: readonly string[];
}

export interface ClientContractMailer {
  readonly messages: readonly string[];
}

export type ClientContractChannelScope = "actor" | "tenant" | "resource";

export interface ClientContractChannel {
  readonly scope: ClientContractChannelScope;
  readonly payload: ProjectedContractSchema;
  readonly presence: boolean;
}

export type ClientContractTransactionMode = "none" | "read" | "write";
export type ClientContractTransactionIsolation =
  | "read committed"
  | "repeatable read"
  | "serializable";

/**
 * The resolved transaction policy as contracts emitted before
 * `@sixthsummit/ship-contract` 1.6 carried it, projected only when it carried
 * more than the defaults. `on` lists `serialization`, `deadlock` and declared
 * error codes. Kept so those contracts still type-check and load.
 */
export interface ClientContractTransactionPolicy {
  readonly mode: ClientContractTransactionMode;
  readonly isolation: ClientContractTransactionIsolation;
  readonly retry?: { readonly on: readonly string[]; readonly attempts: number };
}

/** The mode string for a default policy, otherwise the resolved policy; legacy, see `ClientContractOperation.transaction`. */
export type ClientContractTransaction =
  | ClientContractTransactionMode
  | ClientContractTransactionPolicy;

export interface ClientContractOperation {
  readonly id: string;
  readonly input: Readonly<Record<string, ProjectedContractSchema>>;
  readonly success: readonly ClientContractSuccess[];
  readonly errors: readonly ClientContractError[];
  readonly access: ClientContractAccess;
  /**
   * Legacy: projectors before `@sixthsummit/ship-contract` 1.6 copied the
   * operation's transaction declaration (mode, isolation, retry) here. That is
   * executor policy no browser client acts on, and carrying it meant a
   * server-only change regenerated the client contract. It is no longer
   * emitted; the compiled graph (`ship-api check --emit`, `ship-api inspect
   * operation`) is where operators read it. Clients accept both shapes.
   */
  readonly transaction?: ClientContractTransaction;
  readonly transport?: ClientContractTransport;
  /** Present when the executor enforces an idempotency window for this operation. */
  readonly idempotency?: { readonly windowMs: number };
  /** Present when the executor serves this read from a declared cache. */
  readonly cache?: ClientContractCache;
  /** Cache tags this write operation purges after it commits. */
  readonly invalidates?: readonly string[];
  /** Present only for streaming operations; the client returns a stream handle. */
  readonly response?: ClientContractStreamResponse;
  /** Channel ids this operation publishes to. Absent in pre-realtime manifests. */
  readonly publishes?: readonly string[];
  /** Managed attachment ids this operation binds. Absent when it binds none. */
  readonly attachments?: readonly string[];
  /** Rich text field ids this operation binds. Absent when it binds none. */
  readonly richText?: readonly string[];
  /** JSON-safe projections contributed by registered kernel extensions, keyed by extension id. */
  readonly extensions?: Readonly<Record<string, JsonValue>>;
}

export interface ClientContractCache {
  readonly ttlMs: number;
  readonly scope: "actor" | "tenant" | "public";
  readonly tags: readonly string[];
  /** The Cache-Control the HTTP adapter emits for this policy. */
  readonly cacheControl: string;
}

export interface ClientContractStreamLimits {
  readonly heartbeatMs: number;
  readonly maxDurationMs: number;
  readonly maxFrames: number;
}

export interface ClientContractStreamResponse {
  readonly mode: "stream";
  readonly framing: "sse";
  readonly frame: ProjectedContractSchema;
  /** The terminal value schema; identical to the operation's status 200 success schema. */
  readonly terminal?: ProjectedContractSchema;
  readonly limits: ClientContractStreamLimits;
}

export interface ClientContractSuccess extends ProjectedContractSchema {
  readonly status: number;
}

export interface ClientContractError {
  readonly code: string;
  readonly status: number;
  readonly message: string;
  readonly details?: ProjectedContractSchema;
  /** Application-declared headers required on this failure. */
  readonly headers?: readonly string[];
}

export interface ClientContractTransport {
  readonly kind: string;
  readonly binding?: string;
  readonly metadata?: JsonObject;
}

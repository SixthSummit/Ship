# ShipAPI architecture decision records

Public documentation retains framework decisions and omits private application
identities, deployment records, and client-specific acceptance evidence.

Architecture decision records capture consequential decisions for the ShipAPI redesign, including the context, decision, consequences, and rejected alternatives.

## Process

1. Copy the structure of the most recent ADR into the next zero-padded number.
2. Use one of these statuses: `Proposed`, `Accepted`, `Rejected`, `Superseded`, or `Deprecated`.
3. Link the ADR from the index below and record the addition in the rearchitecture changelog.
4. Do not rewrite an accepted decision to hide a later change. Add a new ADR that supersedes it.
5. Use ADRs for decisions with meaningful architectural consequences. Ordinary implementation details belong in code, tests, or pull requests.

## Index

| ADR | Status | Decision |
|---|---|---|
| [0001](./0001-operation-centric-application-kernel.md) | Accepted | Adopt an operation-centric application kernel as the redesign direction |
| [0002](./0002-pnpm-first-defer-turborepo.md) | Superseded | Adopt pnpm for workspace correctness; add Turborepo only from measured need |
| [0003](./0003-operation-results-and-errors.md) | Accepted | Use status-indexed success schemas and declared error codes |
| [0004](./0004-credential-actor-and-access-boundary.md) | Accepted | Separate transport credentials, actor resolution, and operation access |
| [0005](./0005-http-wire-and-representation-contract.md) | Accepted | Project one stable HTTP wire and representation contract |
| [0006](./0006-executable-transaction-scopes.md) | Accepted | Make transaction declarations executable scopes |
| [0007](./0007-domain-repositories-and-named-projections.md) | Accepted | Keep domain repositories explicit and dynamic reads named |
| [0008](./0008-authorized-tenant-capabilities.md) | Accepted | Require authorized tenant scopes and audited privileged bypasses |
| [0009](./0009-client-safe-contract-projections.md) | Accepted | Project a client-safe manifest, OpenAPI document, and structural operation client |
| [0010](./0010-declared-immediate-effects.md) | Accepted | Declare immediate external effects directly and keep them outside transactions |
| [0011](./0011-explicit-bounded-request-bodies.md) | Accepted | Declare bounded JSON, raw, and multipart request bodies per operation |
| [0012](./0012-v4-replacement-and-release-boundary.md) | Accepted | Make the replacement kernel the v4 GA target and retain an incremental compatibility line |
| [0013](./0013-primitive-form-projection-and-joint-fixture.md) | Accepted | Generate explicit primitive form bindings and verify retained real joint artifacts |
| [0014](./0014-actor-kinds-and-durable-outbox-delivery.md) | Accepted | Declare explicit actor kinds and compose durable outbox delivery, idempotency and retention from framework primitives |
| [0015](./0015-declared-jobs-and-schedules.md) | Accepted | Declare jobs and schedules as system-actor operations with per-key single-runner leases, backpressure, dead-letter recovery, retention and authenticated HTTP triggers |
| [0016](./0016-streaming-response-representation.md) | Accepted | Declare streaming responses as validated frames over SSE with adapter-owned limits and a client stream handle |
| [0017](./0017-declared-realtime-publication.md) | Accepted | Declare realtime publication as kernel channels with a transport-neutral backend contract and a Socket.IO + Redis gateway adapter |
| [0018](./0018-inbound-webhook-operations.md) | Accepted | Declare inbound webhooks as bounded raw-body operations with a pure verifier contract, provider actors after verification, executor idempotency, durable receipt, replay and retention; provider protocols live in an optional adapter package |
| [0019](./0019-declared-read-cache.md) | Accepted | Declare read caching per operation with framework-owned, actor- and tenant-scoped keys and durable tag invalidation |
| [0020](./0020-current-architecture-agent-tooling.md) | Accepted | Replace compatibility MCP and Claude tooling with operation-oriented inspection and evidence-driven workflows |
| [0021](./0021-schema-safety-gates.md) | Accepted | Enforce the production column rules with a migration linter, make migrations a gated release step that refuses to run at boot, and fail CI on physical schema drift |
| [0022](./0022-declared-managed-storage.md) | Accepted | Declare managed storage as an attachment capability with provider adapters, signed intents, lazy variants and durable purge |
| [0023](./0023-declared-transactional-mail.md) | Accepted | Declare mailers with typed messages and pure HTML + text templates, deliver every send as a job run with a per-key ledger claim, provider adapters, a non-production allowlist interceptor and development previews; contracts project message names only |
| [0024](./0024-kernel-ops-console.md) | Accepted | Compose the operator console as declared operations behind the dedicated `console.operate` permission over optional adapter introspection |
| [0025](./0025-first-party-credential-auth.md) | Accepted | First-party credential authentication as declared operations, a kernel actor provider beside Firebase, package-owned tables, policies as configuration and the console auth-audit panel |
| [0026](./0026-declared-rich-text-fields.md) | Accepted | Declare rich text fields as a versioned, kernel-owned document allowlist stored as ProseMirror JSON, rendered server-side through one walker, widened only by named extensions, with embedded images as managed attachments purged with the owning record and an Angular editor built from the same manifest policy |
| [0027](./0027-transaction-isolation-and-retry.md) | Accepted | Declare the isolation level and a bounded retry policy on the operation transaction; the executor alone re-runs a transactional handler after a serialization failure, deadlock or listed declared error with a fresh unit of work, and projections keep existing fingerprints |
| [0028](./0028-kernel-extension-spi.md) | Accepted | Establish the kernel admission rule, target v5 kernel boundary, and composable 4-seam `KernelExtension` SPI (`collect`, `validate`, `projectGraph`/`projectContract`, `bindDependency`/`wrapExecution`/`wrapTransaction`) with deterministic ordering and zero kernel mutation |
| [0029](./0029-auth-strategy-and-package-graduation-tiers.md) | Proposed | Define core (`1.0+`) vs. opt-in extension (`0.x`, two-consumer rule) graduation tiers, record keep/wrap/archive dispositions for `auth-credentials`, `rich-text`, and `console`, and specify `@sixthsummit/ship-auth-clerk` |

# ADR-0028: Kernel admission rule and composable extension SPI

- **Status:** Accepted
- **Date:** 2026-12-18
- **Scope:** Kernel admission boundary, the `KernelExtension` SPI (`defineExtension`, `extensionDependency`, module and operation `extensions` slots), deterministic graph and contract projection hooks, and runtime dependency-binding and execution/transaction wrapping seams
- **Related:** [ADR-0001](./0001-operation-centric-application-kernel.md) · [ADR-0006](./0006-executable-transaction-scopes.md) · [ADR-0009](./0009-client-safe-contract-projections.md) · [ADR-0010](./0010-declared-immediate-effects.md) · [ADR-0012](./0012-v4-replacement-and-release-boundary.md) · [ADR-0014](./0014-actor-kinds-and-durable-outbox-delivery.md) · [ADR-0015](./0015-declared-jobs-and-schedules.md) · [ADR-0017](./0017-declared-realtime-publication.md) · [ADR-0018](./0018-inbound-webhook-operations.md) · [ADR-0019](./0019-declared-read-cache.md) · [ADR-0022](./0022-declared-managed-storage.md) · [ADR-0023](./0023-declared-transactional-mail.md) · [ADR-0026](./0026-declared-rich-text-fields.md) · [ADR-0027](./0027-transaction-isolation-and-retry.md)

## Context

`@sixthsummit/ship-core` (`packages/kernel/src/`) began as a minimal, transport- and infrastructure-independent application kernel. Over successive feature ADRs it grew to ~20.7k lines of source because each new capability that needed:

1. declaration collection across modules,
2. compile-time validation and structured diagnostics,
3. deterministic graph and client-contract projection, or
4. transaction-scoped dependency binding and execution wrapping

had no extension seam and therefore added hardcoded branches to `application.ts`, `executor.ts`, `module.ts`, `operation.ts`, `dependency.ts`, and `packages/contract/src/project.ts`. As a result, optional capabilities such as rich text, managed attachments, transactional mail, inbound webhooks, realtime publication, jobs, and read caching are fused directly into the kernel's compiler and executor.

## Decision

### Kernel admission rule

Every feature proposed for `@sixthsummit/ship-core` must pass a two-part admission test:

> *What essential guarantee requires the kernel to understand this feature specifically? Could the optional package achieve it using existing execution and dependency boundaries?*

If an optional package can preserve its guarantees through the `KernelExtension` SPI, the unit-of-work boundary, or the durable outbox, it does not belong in `@sixthsummit/ship-core`.

### Target v5 kernel boundary (executed in SHIP-3)

This ADR defines the SPI first without moving existing capabilities so the contract and behavior remain unchanged while the seam is proven. Extracting the batteries happens in a follow-up change (SHIP-3) once the boundary below is confirmed:

- **Remains in `@sixthsummit/ship-core` (~4–6k LOC):** operation, module, and provider declarations and boundary checks; actor and access enforcement; tenant capabilities; unit-of-work transaction scopes with isolation and retry; immediate-effect exclusion; durable transactional outbox and runner; executor-owned idempotency; schema contracts; and the `KernelExtension` SPI.
- **Extracts out via `KernelExtension` in SHIP-3:** `rich-text`, `attachment`, `mail`, `webhook`, `realtime` (including `realtime-publication`), `job` (including `runtime`), and `cache` (including `cache-invalidation`).

### The 4-seam `KernelExtension` SPI

Extensions are explicit, immutable values constructed with `defineExtension(...)` and registered directly on `defineApp({ id, modules, extensions })`. There is no global mutable registry. Modules and operations carry an optional `extensions` declaration record keyed by extension id (`ext.module(data)` / `ext.operation(data)`), and capabilities use `extensionDependency({ id, extensionId, role?, providerId?, meta? })` tokens (`scope: "extension"`).

Compilation enforces `SHIP_EXTENSION_ID_DUPLICATE` on duplicate registered extension ids and `SHIP_EXTENSION_UNREGISTERED` whenever a module declaration, operation declaration, operation dependency token, provider token, or provider dependency token references an extension id not registered on the application.

The SPI exposes four seams:

1. **`collect(context)`** — Scans compiled modules, operations, and providers, reports structured diagnostics (`SHIP_*` or extension-owned uppercase codes matching `/^[A-Z][A-Z0-9_]+$/`), and returns immutable extension state stored on `CompiledApplication.extensionState[extension.id]`.
2. **`validate(context)`** — Runs after all extensions have collected state. Receives its own `state`, `getExtensionState(otherId)` for cross-extension checks, `report(diagnostic)`, and `checkDependencies(module, dependencies, subject)` so implied bindings reuse the kernel's missing/import/export checks. When an `ExtensionDependencyToken` declares `providerId`, reachability, cycle, and captive-lifetime checks target that backing provider id.
3. **`projectGraph(context)` & `projectContract(context)`** —
   - `projectGraph` returns optional `{ app?, modules?, operations? }` JSON-safe values validated and deep-frozen under `extensions[extension.id]` on the corresponding graph nodes (never mutating top-level built-in graph fields).
   - `projectContract` runs inside `@sixthsummit/ship-contract` (keeping `@sixthsummit/ship-core` free of `zod` and `@sixthsummit/ship-contract` runtime dependencies). It receives a `projectSchema(schema, context)` callback so extensions project Standard Schemas through the contract projector, returns optional `{ app?, operations?, excludeOperations? }`, and emits JSON-safe values under `extensions[extension.id]` on `ClientContract` and `ClientContractOperation` (and `x-ship-extensions` in OpenAPI).
4. **`bindDependency(context)`, `wrapExecution(context, next)`, & `wrapTransaction(context, next)`** —
   - `bindDependency` resolves `ExtensionDependencyToken` bindings inside `resolveBindings`, receiving the active transaction `scope` when running inside a unit of work plus `resolveProvider(providerId)`. Extensions without `bindDependency` fall back to resolving `token.providerId ?? token.id`.
   - `wrapExecution` wraps operation execution (outside the unit of work) with access to validated `input`, `context`, `state`, `getExtensionState`, `resolveProvider`, and a per-executor `executorStore: Map<string, unknown>` for process-local single-flight or memoization state. Declared `OperationFailure` throws from core execution are converted to `OperationFailureResult` before returning to outer wrappers so wrappers observe declared failures as values.
   - `wrapTransaction` wraps handler invocation inside each unit-of-work attempt with the active `scope`, `transactionMode` (`"read" | "write"`), and `attempt` number. Propagating `OperationFailure` or `OperationExecutionError` rolls back the transaction and preserves executor retry semantics.

### Ordering, determinism, and backwards compatibility

- Compile phases (`collect`, `validate`), `projectGraph`, and `projectContract` always execute in lexicographically sorted `extension.id` order, making emitted graphs and contracts independent of array registration order.
- Runtime wrappers (`wrapExecution` and `wrapTransaction`) compose in declared `defineApp({ extensions })` order, with `extensions[0]` outermost.
- When no extensions project data, the `extensions` property is omitted from `ApplicationGraph`, `ModuleGraphNode`, `OperationGraphNode`, `ClientContract`, `ClientContractOperation`, and OpenAPI output, keeping all existing shapes and contract fingerprints identical.
- `isDependencyToken` keeps its closed allowlist of scopes (now including `"extension"`) rather than accepting arbitrary scope strings.

### Failure attribution

- Compile-time invalid diagnostics fail with `SHIP_EXTENSION_DIAGNOSTIC_INVALID`; unexpected throws in `collect`/`validate`/`projectGraph` become `SHIP_EXTENSION_HOOK_FAILED`; malformed or non-JSON graph projections become `SHIP_EXTENSION_GRAPH_INVALID`.
- Contract projection errors rethrow `ContractProjectionError`, malformed projections become `SHIP_CONTRACT_EXTENSION_INVALID`, and unexpected throws become `SHIP_CONTRACT_EXTENSION_FAILED`.
- Runtime throws of `OperationExecutionError` propagate untouched; `OperationFailure` flows through declared failure handling (or triggers transaction rollback/retry inside `wrapTransaction`); unexpected throws in `bindDependency` wrap as `SHIP_OPERATION_EXTENSION_BIND_FAILED` and in `wrapExecution`/`wrapTransaction` wrap as `SHIP_OPERATION_EXTENSION_FAILED`.

## Consequences

- Optional framework capabilities and consumer-authored extensions can register declarations, emit compile diagnostics, project deterministic graph and contract metadata, bind transaction-scoped capabilities, and wrap execution without editing `@sixthsummit/ship-core`.
- `@sixthsummit/ship-core` remains edge-safe with zero `node:*`, `zod`, or `@sixthsummit/ship-contract` runtime dependencies.
- Extraction of the seven built-in batteries can proceed cleanly and incrementally in SHIP-3 using this exact SPI.

## Rejected alternatives

- **Global mutable extension registry:** Breaks explicit composition, creates order-dependent compilation across test suites, and weakens multi-app isolation in one process.
- **Allowing extensions to write arbitrary top-level graph or contract fields:** Risks collisions between extensions and breaks deterministic namespacing; every projection lives under `extensions[extension.id]`.
- **Making `@sixthsummit/ship-core` depend on `@sixthsummit/ship-contract` or `zod`:** Violates the kernel's minimal, dependency-free, edge-safe boundary. Passing `projectSchema` from `@sixthsummit/ship-contract` preserves decoupling.
- **Accepting arbitrary strings for `DependencyToken.scope`:** Weakens token validation; a single `"extension"` scope carrying validated `extensionId`, optional `extensionRole`, and optional `providerId` keeps the token contract tight while remaining open-ended.
- **Extracting all seven batteries in the same pull request as the SPI:** Too large and risky to review atomically; landing and proving the SPI first keeps SHIP-2 focused and backwards compatible.

---
"@sixthsummit/ship-core": minor
"@sixthsummit/ship-drizzle": minor
"@sixthsummit/ship-cache-redis": minor
"@sixthsummit/ship-realtime-socketio": patch
"@sixthsummit/ship-cli": minor
"@sixthsummit/ship-angular": minor
---

Add opinionated stack presets, production safety guardrails, Angular query defaults, and incremental CLI scaffolding:

- **`@sixthsummit/ship-core`:** Added `isDevelopmentDiagnosticEnabled()` (code-level `NODE_ENV !== "production"` guard) and `createExecutor(app, { outputValidation, onOutputValidationMismatch, nodeEnv })` supporting `"strict"`, `"shadow"`, and `"strict-in-dev"` with isolated mismatch reporting.
- **`@sixthsummit/ship-drizzle`:** Added `shipPostgresTables()` and `createShipPostgresStack()` to wire unit of work, shared-table outboxes, idempotency, webhooks, jobs + advisory locks, attachment ledger, mail ledger, and idempotent shutdown from one config.
- **`@sixthsummit/ship-cache-redis`:** Added `createShipRedisStack()`, `DEFAULT_REDIS_KEEP_ALIVE_MS`, `SHIP_REDIS_FAIL_FAST_OPTIONS`, and `SHIP_REDIS_RETRY_FOREVER_OPTIONS` with TCP keep-alive, `setMaxListeners(0)`, and deterministic shutdown ordering.
- **`@sixthsummit/ship-realtime-socketio`:** Defaulted owned Redis connections in `createIoredisTransport()` to `keepAlive: 30_000` and `setMaxListeners(0)`.
- **`@sixthsummit/ship-angular`:** Forwarded `AbortSignal` in `ApiClient` and `createResource`, and added `QUERY_STALE` tiers and `createVisibilityGatedInvalidator()` to `@sixthsummit/ship-angular/query`.
- **`@sixthsummit/ship-cli`:** Added `ship-api add module <module-id>` and `ship-api add operation <module-id>.<operation-name>` generating plain Zod 4 schemas, module/app wiring, and colocated Vitest tests.

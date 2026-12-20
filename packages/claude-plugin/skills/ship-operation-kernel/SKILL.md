---
name: ship-operation-kernel
description: Understand, implement, review, and verify ShipAPI operation-kernel applications using the five graph inspection MCP tools and ship-api CLI.
---

# ShipAPI Operation Kernel

The compiled application graph (`defineApp`, `defineModule`, `defineOperation`) defines behavior.
Transport adapters, generated contracts, and OpenAPI documents project from that graph.

## 1. Understand

Inspect the compiled graph before scanning the whole repository:

- MCP tools (preferred when `ship-mcp-server` is configured): `check_app`, `list_operations`,
  `inspect_node`, `affected`, and `get_contract`.
- Equivalent CLI commands:
  - `pnpm ship-api check --format json`
  - `pnpm ship-api inspect app --format json`
  - `pnpm ship-api inspect <app|module|operation|provider|channel|job> <id> --format json`
  - `pnpm ship-api affected <app|module|operation|provider|channel|job> <id> --format json`

All graph tools are read-only over declared metadata in `ship.config.ts`. Remember `affected`
follows declared graph edges only; it does not trace arbitrary source imports, test files, or live
runtime behavior.

## 2. Implement a feature

1. Scaffold with real CLI commands:
   - `pnpm ship-api add module <module-id>`
   - `pnpm ship-api add operation <module-id>.<operation-name> [--method <m>] [--path <p>] [--transaction none|read|write]`
2. Declare operation schemas with plain Zod 4. Use `@sixthsummit/ship-contract/schema` helpers
   (`isoDateTimeString()`, `isoDateTimeCodec()`, `isoDateString()`, `wireSchema()`) for date or
   transformed wire fields; reserve `contractSchema()` as an escape hatch for non-Zod vendors or
   top-level opaque values.
3. Enforce explicit boundaries:
   - Declare `access` on the operation so direct execution and HTTP share one policy.
   - Declare `errors` for expected failures instead of throwing protocol-shaped errors.
   - Declare `transaction: "write"` for writes and bind a unit-of-work dependency.
   - Keep raw Drizzle operators inside repository files and apply tenant predicates with authorized
     tenant scopes.
   - Never detach work from a transaction callback or run immediate external effects inside a
     transaction; hand off durable work through an outbox.
4. Prefer paved-road presets and guards:
   - Use `createShipPostgresStack` / `shipPostgresTables` (`@sixthsummit/ship-drizzle`) and
     `createShipRedisStack` (`@sixthsummit/ship-cache-redis`) for shared client wiring and
     deterministic shutdown.
   - Guard dev-only diagnostics with `isDevelopmentDiagnosticEnabled` or
     `outputValidation: "strict-in-dev"` (`@sixthsummit/ship-core`).
5. Never hand-edit `.ship/contract.json`, `.ship/contract.ts`, or `.ship/openapi.json`; regenerate
   them with `pnpm run contract`.

## 3. Review

Combine the actual `git diff` with deterministic tool evidence:

1. Run `check_app` (or `pnpm ship-api check --format json`) and `affected` for every modified shared
   module, operation, or provider.
2. Audit source for authorization checks, tenant predicates, transaction rollback safety,
   idempotency, error declarations, and client-contract exclusions (for example inbound webhooks).
3. Clearly separate **deterministic findings** (compiler diagnostics, type/lint/test failures,
   declared graph edges) from **reviewer judgments** (design tradeoffs, missing test cases,
   uncertain runtime behavior).

## 4. Verify and QA brief

1. Run `pnpm run verify` (Biome, graph check, TypeScript, unit tests, coverage, integration tests,
   production build, and contract generation).
2. Summarize observed changes, exact commands run with pass/fail results, and explicitly labeled
   untested scenarios. Do not assume an external QA system, deployment, or automatic handoff.

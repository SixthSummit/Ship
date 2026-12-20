# Agents Guide — Ship

Ship is a pnpm + Turborepo monorepo for **ShipAPI** (an operation-oriented TypeScript application kernel and focused adapters under `packages/`) and **ShipAngular** (a signal-first Angular 20 frontend framework under `packages/angular/`). Angular-specific guidance lives in [angular/AGENTS.md](angular/AGENTS.md). Release mechanics live in [RELEASE_GUIDE.md](RELEASE_GUIDE.md); all Changesets live at the repository root.

## Environment

Use Node.js `24.24.0` (engines: `^22.24.0 || ^24.24.0 || >=26.15.1`) and the pinned `pnpm@10.34.6`. `engine-strict` is enabled.

## Packages

| Directory | Package | Responsibility |
| --- | --- | --- |
| `packages/kernel` | `@sixthsummit/ship-core` | Operations, modules, provider graph, execution, dev diagnostic guards, access, and tenant capabilities |
| `packages/hono` | `@sixthsummit/ship-hono` | HTTP transport declarations, bounded bodies, CORS, credentials, and Hono projection |
| `packages/drizzle` | `@sixthsummit/ship-drizzle` | Transaction-scoped unit of work, `createShipPostgresStack`/`shipPostgresTables` presets, domain repositories, and explicit predicates |
| `packages/contract` | `@sixthsummit/ship-contract` | Browser-safe structural client, manifest projection, codecs, and OpenAPI 3.1 |
| `packages/cli` | `@sixthsummit/ship-cli` | `ship-api` scaffold (`create`, `add module`, `add operation`), graph check/inspect/affected, shared inspection core (`./inspect`), contract emission, and route migration accounting |
| `packages/mcp-server` | `@sixthsummit/ship-mcp-server` | Operation-kernel stdio MCP server exposing `check_app`, `list_operations`, `inspect_node`, `affected`, and `get_contract` (ADR-0020) |
| `packages/claude-plugin` | `@sixthsummit/ship-claude-plugin` | Lean Claude Code plugin (one shared skill, four commands, `.mcp.json`, zero hooks) |
| `packages/auth-firebase` | `@sixthsummit/ship-auth-firebase` | Optional Firebase credential and actor adapter |
| `packages/auth-credentials` | `@sixthsummit/ship-auth-credentials` | First-party password/MFA/session credential auth module and actor provider |
| `packages/cache` | `@sixthsummit/ship-cache` | Declared read caching extension, actor/tenant-scoped keys, and durable invalidation outbox |
| `packages/cache-redis` | `@sixthsummit/ship-cache-redis` | Optional Redis backend and `createShipRedisStack` shared-client preset for declared read caching |
| `packages/jobs` | `@sixthsummit/ship-jobs` | Declared jobs and schedules extension, single-runner leases, dead-letter recovery, and runtime |
| `packages/jobs-bullmq` | `@sixthsummit/ship-jobs-bullmq` | Optional BullMQ jobs backend |
| `packages/realtime` | `@sixthsummit/ship-realtime` | Declared realtime channels extension, publication outbox, and backend contract |
| `packages/realtime-socketio` | `@sixthsummit/ship-realtime-socketio` | Socket.IO + Redis gateway for declared realtime channels (`docs/v4/realtime.md`) |
| `packages/webhooks` | `@sixthsummit/ship-webhooks` | Declared inbound webhook extension, durable receipt/replay, and pure provider signature verifiers |
| `packages/push` | `@sixthsummit/ship-push` | Optional encrypted VAPID Web Push sender |
| `packages/storage` | `@sixthsummit/ship-storage` | Declared managed storage with signed uploads, variants, and durable purge |
| `packages/mail` | `@sixthsummit/ship-mail` | Declared transactional mail delivered through the jobs capability |
| `packages/console` | `@sixthsummit/ship-console` | Operator console module behind `console.operate` |
| `packages/rich-text` | `@sixthsummit/ship-rich-text` | Declared rich text fields with allowlisted rendering and attachment reconciliation |
| `packages/schema-lint` | `@sixthsummit/ship-schema-lint` | Drizzle PostgreSQL migration linter, schema snapshot check, and boot guard |
| `packages/observability-otel` | `@sixthsummit/ship-observability-otel` | Optional OpenTelemetry SDK, tracing helpers, and Prometheus metrics |
| `packages/testing` | `@sixthsummit/ship-testing` | Development-only parity helpers, in-memory fakes, and disposable PostgreSQL harness |
| `packages/angular` | `@sixthsummit/ship-angular` | Frontend-only Angular 20 framework and typed operation clients |

Other key directories:

- `fixtures/consumers/minimal` and `fixtures/consumers/customized` — packed golden consumer applications.
- `fixtures/joint-conformance/` — shared ShipAPI ↔ ShipAngular contract fixture.
- `apps/docs/` and `apps/angular-docs/` — Starlight docs sites projected from `docs/` and `angular/docs/`.
- `docs/rearchitecture/decisions/` — architecture decision records (ADRs) (see [ADR-0012](docs/rearchitecture/decisions/0012-v4-replacement-and-release-boundary.md) for the v5 clean break).
- `scripts/` — build, pack, edge smoke, isolated runtime audit, CI planning, and release scripts.

## Authoring rules

1. **Public repository hygiene:** Never name customers or their products anywhere in this repository — not in code, docs, ADRs, comments, fixtures, tests, changelogs, commit messages, or PR descriptions. Use "a consumer" or synthetic examples.
2. **One authoritative model:** Define operations with `defineOperation` (stable ID, input/output schemas, errors, access, transaction mode, dependencies, effects, optional transport). Compose them with `defineModule` and `defineApp`. Do not introduce parallel route registries or compatibility shims.
3. **Access & lifetimes:** Enforce access policy on the operation so direct execution and HTTP share one boundary. Singleton providers must never capture operation-lifetime dependencies.
4. **Transactions & data access:** Inject a unit-of-work capability for transactional operations and construct explicit domain repositories from its Drizzle transaction. Keep raw Drizzle value imports inside `packages/drizzle/src/**`, `packages/auth-credentials/src/drizzle.ts`, or consumer repositories (enforced by ESLint). Never detach work from a transaction callback or run immediate external effects inside a transaction; use an outbox for durable handoff.
5. **Tenancy:** Authorize tenant selection with `createTenantScopeAuthority`. Pass authentic tenant scopes to repositories and still apply tenant predicates in queries.
6. **HTTP & client boundary:** Declare HTTP transport through `@sixthsummit/ship-hono` (never read raw `c.req.json()`/`query()`/`param()` outside `packages/hono/src/**`, enforced by ESLint). Emit browser-safe contracts and clients through `@sixthsummit/ship-contract` and `@sixthsummit/ship-cli`. Plain Zod 4 schemas project natively into contracts and OpenAPI; use `isoDateTimeString()`, `isoDateTimeCodec()`, `isoDateString()`, or `wireSchema()` from `@sixthsummit/ship-contract/schema` for date or transformed fields, and reserve `contractSchema()` strictly as an escape hatch for non-Zod vendors or top-level binary/named-codec values. Browser code must never import server graphs, Hono, Drizzle, or Node-only adapters.
7. **Shared runtime peers:** `hono`, `drizzle-orm`, and `ioredis` are peer dependencies of the adapters that expose or accept their instances so consumers resolve exactly one copy (see [docs/VERSIONING.md](docs/VERSIONING.md)).
8. **Env, presets & build artifacts:** Read environment variables only at validated process-startup boundaries. Prefer `createShipPostgresStack`/`shipPostgresTables` (`@sixthsummit/ship-drizzle`) and `createShipRedisStack` (`@sixthsummit/ship-cache-redis`) so shared clients keep TCP keep-alive, `setMaxListeners(0)`, and deterministic shutdown ordering. Guard dev-only crash diagnostics with `isDevelopmentDiagnosticEnabled` or `outputValidation: "strict-in-dev"` (`@sixthsummit/ship-core`). On Angular, forward `AbortSignal`, use `QUERY_STALE` tiers, and coalesce realtime invalidations through `createVisibilityGatedInvalidator` (`@sixthsummit/ship-angular/query`). Never import from `lib/` build outputs or hand-edit generated docs under `apps/docs/src/content/docs/` (edit canonical files in `docs/` and `angular/docs/`).
9. **Tests & evidence:** Test direct executor behavior, HTTP/client parity, and real PostgreSQL rollback/isolation where applicable. Do not skip required checks or leave failing gates unexplained.

## Verification commands

Run from repository root under Node `24.24.0`:

```sh
pnpm install --frozen-lockfile
pnpm run verify:fast              # API check + type-check + changed tests
pnpm run check                    # Biome + ESLint architecture rules + Angular lint/format
pnpm run type-check               # Strict TypeScript across API and Angular
pnpm run build                    # Turbo package graph and docs sites
pnpm run ci                       # Full API CI + joint conformance + Angular CI
pnpm run test:integration         # Real PostgreSQL / container tests (Docker required)
pnpm run test:pack                # Pack, install, type-check, scaffold, and reproducibility checks
pnpm run test:edge                # Cloudflare Workers dry-run bundle boundary check
pnpm run test:consumer:minimal    # Minimal packed golden consumer (Docker required)
pnpm run test:consumer:customized # Customized packed golden consumer (Docker required)
pnpm run test:joint               # Fresh API artifacts consumed by ShipAngular
pnpm run audit:runtime            # Isolated runtime dependency audit (high/critical hard-fail)
pnpm run docs:build               # API Starlight documentation build
```

## Commits and releases

- Follow Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`, `ci:`; use `!` or `BREAKING CHANGE:` for breaking changes).
- Changesets (`pnpm exec changeset`) owns package versions and changelogs. Add a root `.changeset/*.md` file for every consumer-visible change.
- Branches: `dev` prepares alpha snapshots; `main` publishes stable releases (gated by `SHIP_PUBLISH_ENABLED` and `npm` environment approval).

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->

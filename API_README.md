# ShipAPI

ShipAPI is a TypeScript application kernel for defining operations once and
projecting them onto runtime and tooling adapters.

The operation kernel and focused adapters are maintained on `dev`; stable releases
come from `main`. Package release status and application production rollout are
separate decisions. See [package changelogs](CHANGELOG.md) for released versions
and `.changeset/` for pending changes.

## Architecture

```text
typed operation declarations
        ↓
validated application graph
        ├── direct execution
        ├── Hono HTTP routes
        ├── client-safe contract
        ├── OpenAPI
        ├── route migration accounting
        └── deterministic diagnostics and impact queries
```

An operation declares its stable ID, input and status-indexed output schemas,
errors, access, transaction mode, dependencies, effects, and optional transport.
The graph is executable. It rejects missing providers, hidden effects, unsafe
transactions, duplicate routes, invalid schemas, and boundary violations without
depending on an agent prompt or framework-specific base class.

## Packages

| Package | Responsibility |
| --- | --- |
| `@sixthsummit/ship-core` | Operations, modules, graph, execution, access, dependencies, effects, and capabilities |
| `@sixthsummit/ship-hono` | HTTP declarations, bounded bodies, credentials, and Hono projection |
| `@sixthsummit/ship-drizzle` | Transaction-scoped capabilities and explicit repository primitives |
| `@sixthsummit/ship-contract` | Browser-safe structural client, manifest, codecs, and OpenAPI projection |
| `@sixthsummit/ship-auth-firebase` | Optional Firebase credential and actor adapter |
| `@sixthsummit/ship-auth-credentials` | First-party credential auth: password accounts, verification, MFA, sessions, audit log; actor provider beside Firebase |
| `@sixthsummit/ship-cache` | Declared read caching extension, actor/tenant-scoped keys, and durable invalidation outbox |
| `@sixthsummit/ship-cache-redis` | Optional Redis backend for declared read caching |
| `@sixthsummit/ship-jobs` | Declared jobs and schedules extension, leases, dead-letter recovery, and worker runtime |
| `@sixthsummit/ship-jobs-bullmq` | Optional BullMQ jobs backend |
| `@sixthsummit/ship-realtime` | Declared realtime channels extension, publication outbox, and transport-neutral backend contract |
| `@sixthsummit/ship-realtime-socketio` | Socket.IO + Redis realtime gateway |
| `@sixthsummit/ship-push` | Optional encrypted VAPID Web Push delivery |
| `@sixthsummit/ship-mail` | Declared transactional mail: typed sender, send ledger, allowlist interceptor, previews, log and Resend adapters |
| `@sixthsummit/ship-console` | Operator console: jobs, cron, webhook receipts, realtime channels and outboxes behind `console.operate` |
| `@sixthsummit/ship-rich-text` | Declared rich text fields: versioned document allowlist, server-side rendering, embedded managed attachments |
| `@sixthsummit/ship-storage` | Declared managed storage: signed uploads, variants, durable purge; disk, S3/R2, GCS adapters |
| `@sixthsummit/ship-webhooks` | Declared inbound webhook extension, durable receipt/replay, and pure provider signature verifiers |
| `@sixthsummit/ship-schema-lint` | Migration linter, schema snapshot check, gated release preset and boot guard |
| `@sixthsummit/ship-observability-otel` | Optional OpenTelemetry integration |
| `@sixthsummit/ship-testing` | Parity fixtures and disposable PostgreSQL support |
| `@sixthsummit/ship-cli` | Graph checks, inspection, impact, contract emission, and compatibility checks |
| `@sixthsummit/ship-mcp-server` | Operation-kernel stdio MCP server (ADR-0020) |
| `@sixthsummit/ship-claude-plugin` | Lean Claude Code plugin with shared skill, commands, `.mcp.json`, and zero hooks |

Core has no HTTP, ORM, auth-provider, logger, or telemetry dependency. Adapters
can be selected without pulling their trust zones into every application.

## Small application

```ts
import {
  defineApp,
  defineModule,
  defineOperation,
  publicAccess,
} from "@sixthsummit/ship-core";
import { createHonoAdapter, http } from "@sixthsummit/ship-hono";
import { z } from "zod";

const health = defineOperation({
  id: "system.health",
  transport: http.get("/health"),
  input: {},
  output: { 200: z.object({ ok: z.literal(true) }) },
  successStatus: 200,
  errors: [],
  access: publicAccess(),
  transaction: "none",
  dependencies: {},
  handler: async () => ({ ok: true as const }),
});

const system = defineModule({
  id: "system",
  operations: [health],
  providers: [],
  imports: [],
  exports: [],
});

export const app = defineApp({ id: "example", modules: [system] });
export const server = createHonoAdapter(app);
```

The direct executor tests the same operation without HTTP. The contract and CLI
project from `app`; no second route/schema registry is maintained.

Production-shaped examples live in
[`fixtures/consumers/minimal`](fixtures/consumers/minimal) and
[`fixtures/consumers/customized`](fixtures/consumers/customized). Their runner
installs physical package archives outside this workspace before compiling,
testing, and booting them.

## Installation

Use Node.js 22.24.0, 24.24.0, or 26.15.1 or newer and the pnpm version pinned in `package.json`.
Packages use public npmjs releases under `@sixthsummit`; no read token is required.
See [the release guide](RELEASE_GUIDE.md) for alpha and stable release channels.
Pin exact released versions for deployed applications.

## Verification

```sh
corepack enable
pnpm install --frozen-lockfile

pnpm run verify:fast
pnpm run verify
```

`verify` runs Biome and architecture rules, every workspace type check/build,
the full Vitest and coverage suites, real PostgreSQL integration tests, edge
bundling, packed-package installation, both golden consumers, docs, and the
isolated runtime dependency audit.

Useful focused commands:

```sh
pnpm run check
pnpm run type-check
pnpm test
pnpm run test:coverage
pnpm run test:integration
pnpm run test:edge
pnpm run test:pack
pnpm run test:consumer:minimal
pnpm run test:consumer:customized
pnpm run docs:build
pnpm run audit:runtime
```

## Documentation and release status

- [Quick start](docs/v4/quick-start.md)
- [Feature pages](docs/v4/features/) for storage, mail, console, credential auth, rich text, schema safety and observability; [realtime](docs/v4/realtime.md) and [streaming](docs/v4/streaming.md)
- [Consumer migration playbook](docs/MIGRATION_V3_TO_V4.md) and [upgrade notes](docs/UPGRADING.md)
- [Public API surface](docs/PUBLIC_API_SURFACE.md)
- [Architecture decisions](docs/rearchitecture/decisions/README.md)
- [Implementation status and dated evidence](docs/V4_STATUS.md)
- [Package changelogs](CHANGELOG.md)
- [Versioning](docs/VERSIONING.md) and [release process](docs/RELEASING.md)

Dated architecture and consumer evidence records describe the commits tested at
that time. They are not a claim that the current checkout passed those checks or
that an application is approved for production.

## v5 clean break

The legacy v4 route-first compatibility layer (`@sixthsummit/ship-api`,
`DrizzleEntityService`, `hc<typeof app>()`, source-copied `modules/` and
`libraries/`, and legacy MCP/plugin packages) has been removed in v5 (see
[ADR-0012](docs/rearchitecture/decisions/0012-v4-replacement-and-release-boundary.md)).
All applications target the focused operation-kernel packages below.

## Repository layout

```text
packages/
  kernel/              @sixthsummit/ship-core
  hono/                @sixthsummit/ship-hono
  drizzle/             @sixthsummit/ship-drizzle
  contract/            @sixthsummit/ship-contract
  auth-firebase/       Firebase adapter
  auth-credentials/    first-party credential auth
  cache/               declared read caching extension
  cache-redis/         Redis cache backend adapter
  jobs/                declared jobs and schedules extension
  jobs-bullmq/         BullMQ jobs backend
  realtime/            declared realtime channels extension
  realtime-socketio/   Socket.IO + Redis gateway
  webhooks/            inbound webhooks extension and verifiers
  push/                Web Push sender
  storage/             managed storage
  mail/                transactional mail
  console/             operator console
  rich-text/           rich text fields
  schema-lint/         schema safety tooling
  observability-otel/  OpenTelemetry adapter
  testing/             development-only fixtures
  cli/                 graph, contract, and compat tooling
  mcp-server/          operation-kernel stdio MCP server
  claude-plugin/       lean Claude Code plugin
  angular/             @sixthsummit/ship-angular
fixtures/consumers/    packed minimal and customized consumers
docs/rearchitecture/   RFC execution records, ADRs, gates, and changelog
apps/docs/             generated Starlight documentation site
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) before changing
the repository. Conventional Commits communicate intent; Changesets alone owns
package versions and changelogs.

Licensed under Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

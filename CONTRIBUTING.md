# Contributing to ShipAPI

Thanks for your interest. The operation kernel and its focused adapters are maintained on `dev` (alpha snapshots), with stable releases from `main`. Contributions are most useful in these shapes:

- **Bug reports + reproductions** for the kernel, adapters, or CLI.
- **Documentation fixes** — typos, broken links, stale code samples, missing concepts.
- **Security disclosures** — see [`SECURITY.md`](SECURITY.md). Don't open public issues for vulnerabilities.

For larger changes (new packages, new CLI commands, public-API changes), open a discussion or issue first so we can align on scope before you write code.

## Repo layout

Ship is a pnpm + Turborepo monorepo. The package table in [`AGENTS.md`](AGENTS.md) is the map; in short:

- `packages/kernel/` — `@sixthsummit/ship-core`, the operation kernel
- `packages/hono/`, `packages/drizzle/`, `packages/contract/`, `packages/cli/`, `packages/testing/` — transport, database, contract, tooling and test adapters
- `packages/auth-firebase/`, `packages/auth-credentials/`, `packages/jobs-bullmq/`, `packages/realtime-socketio/`, `packages/webhooks/`, `packages/cache-redis/`, `packages/storage/`, `packages/mail/`, `packages/console/`, `packages/rich-text/`, `packages/schema-lint/`, `packages/push/`, `packages/observability-otel/` — optional capabilities and adapters
- `packages/angular/` — `@sixthsummit/ship-angular`; guidance in [`angular/AGENTS.md`](angular/AGENTS.md)
- `apps/docs/`, `apps/angular-docs/` — Astro + Starlight docs sites projected from `docs/` and `angular/docs/`
- `fixtures/consumers/` — the minimal and customized golden consumers

Read [`AGENTS.md`](AGENTS.md) before touching code — it's the entry-point doc for the monorepo (where things live, common pitfalls, how to verify your work).

## Development workflow

Use Node.js 24.24.0 for local development. The workspace also accepts patched releases on the Node 22 line starting at 22.24.0, and Node 26.15.1 or newer.

```sh
# 1. Fork + clone
git clone git@github.com:<you>/Ship.git
cd Ship

# 2. Install
corepack enable
pnpm install --frozen-lockfile

# 3. Branch from dev
git checkout -b <type>/<short-description>

# 4. Make changes; check locally
pnpm run verify:fast # Biome + architecture rules + TypeScript + affected tests
pnpm run ci          # merge loop: checks + TypeScript + build + unit tests + Angular CI

# 5. Enable the repository commit template once per clone
git config --local commit.template "$(git rev-parse --show-toplevel)/.gitmessage"

# 6. Commit using Conventional Commits — see below
# 7. Push + open a PR using .github/pull_request_template.md
```

## Conventional Commits

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/). Common types:

- `feat:` — new framework / plugin / CLI feature
- `fix:` — bug fix
- `feat!:` / `BREAKING CHANGE:` footer — breaking change
- `docs:` — documentation only
- `refactor:` — code change without behavior change
- `test:` — test-only changes
- `ci:` — CI / workflow / pipeline changes
- `chore:` — tooling, deps, internal cleanup

Scope (optional): area of the change. Common scopes: `(kernel)`, `(hono)`, `(drizzle)`, `(contract)`, `(cli)`, `(angular)`, `(docs)`.

Examples:

```
feat(v4): add idempotency middleware with Redis-backed dedup
fix(cli): handle relative paths in `migrate-orm --write`
ci: cache pnpm artifacts across workflow steps
docs(v4): document subprotocol-header WebSocket auth
```

The repository's [`.gitmessage`](.gitmessage) provides the supported types, subject rules, body prompts, and breaking-change footer. It helps authors compose a valid message but is not enforcement by itself. Changesets—not commit prefixes—control package versions and package changelogs.

## Releases — Changesets

Versions and CHANGELOG entries are managed by [Changesets](https://github.com/changesets/changesets). For any **user-visible** change (new feature, bug fix, breaking change), add a changeset alongside your PR:

```sh
pnpm exec changeset
# answer prompts: which packages, bump type (patch/minor/major), summary
git add .changeset && git commit
```

For PRs that are purely internal (CI tweaks, refactors with no observable impact, docs-only edits in `apps/docs/`), no changeset is needed — Conventional Commit type guides reviewers, but versioning only fires when a changeset is present.

CI previews the combined Changesets plan. Publishing is a separate workflow triggered by merges, gated by `SHIP_PUBLISH_ENABLED` and approval in the `npm` environment: `dev` produces alpha snapshots, while `main` publishes stable versions after a version-bookkeeping PR. Packages target public npmjs. See the [release guide](RELEASE_GUIDE.md) for setup and exact steps.

## PR checklist

Before opening a PR:

- [ ] `pnpm run ci` passes locally
- [ ] Phase-boundary changes run `pnpm run verify` (integration and audit prerequisites documented if unavailable)
- [ ] New code has tests (unit + integration where applicable)
- [ ] AI-generated or AI-assisted tests were reviewed for correctness, meaningful assertions, edge cases, determinism, and cleanup
- [ ] The applicable coverage gate passes and changed production behavior meets the 80% target where measured
- [ ] Public-API changes are reflected in `AGENTS.md` / relevant docs under `docs/`
- [ ] If you touched the HTTP/kernel boundary, `pnpm run test:edge` still passes
- [ ] No secrets, no hardcoded fallbacks, no committed `.env` files

The repository's [pull request template](.github/pull_request_template.md) captures the required contract, test, security, release, risk, rollback, and review evidence. Complete applicable items and explain anything intentionally omitted.

## For maintainers

- [Ship release guide](RELEASE_GUIDE.md) — root Changesets workflow, independent versions, and manually enabled publishing.

## Writing `defineEnv` schemas

`defineEnv()` runs at startup, and on failure it logs each Zod issue's `message` via `console.error` so operators see exactly what's broken before the app aborts. Observability stacks (Stackdriver, Datadog, Loki) capture stdout/stderr by default — anything in those messages becomes searchable, indexed, and forwarded.

The framework's `scrubSecrets` helper regex-replaces common secret-value shapes (`sk-…`, `xoxb-…`, JWT, AWS access keys, generic long base64/hex) with `<redacted>` before logging, so a slipped value is the second-best outcome. The first-best outcome is **not putting the value in the message at all**:

```ts
// BAD — interpolates the raw value into the error
SESSION_SECRET: z.string().min(32).refine(
  (v) => v.startsWith("sk-"),
  (v) => ({ message: `got "${v}"` }),   // ← `v` is the secret
),

// GOOD — schema-level constraint; Zod's default message names the rule, not the value
SESSION_SECRET: z.string().min(32).startsWith("sk-"),
```

Stick to schema combinators (`.min()`, `.startsWith()`, `.regex()`, `.url()`) where possible. When a `.refine` is unavoidable, write the error message without `${value}` interpolation.

## Repository scope

Keep this repository specific to the framework. Application code, client
inventories, production schemas, deployment receipts, and private migration plans
belong in their application repositories. Use synthetic, framework-owned fixtures
for regression and conformance tests; do not copy a client's contract or source.

## License

This project is licensed under Apache-2.0 (see [`LICENSE`](LICENSE)). Contributions intentionally submitted for inclusion are provided under the same license unless explicitly stated otherwise. Contributors retain their copyright.

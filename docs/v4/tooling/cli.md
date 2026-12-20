# CLI reference

`ship-api` is ShipAPI's command-line tool, published by `@sixthsummit/ship-cli`.

Install the focused CLI as a development dependency in operation-based apps:

```sh
pnpm add -D @sixthsummit/ship-cli
```

## `create` — operation-native application

```sh
pnpm dlx "@sixthsummit/ship-cli@<exact-version>" create my-api --skip-install
```

The focused command creates one minimal, tested application shape. It writes a
public health operation, Hono projection, direct and HTTP tests, strict
TypeScript, Biome, 80% coverage thresholds, graph/contract scripts,
`AGENTS.md`, `.claude/skills/ship-operation-kernel/SKILL.md`, `.gitmessage`,
and a pull-request template. It installs with pnpm unless `--skip-install` is
present.

The build-generated release manifest pins `@sixthsummit/ship-core`,
`@sixthsummit/ship-hono`, `@sixthsummit/ship-contract`, and the CLI to the exact
versions reviewed together. The pack gate rejects a stale manifest, creates the
app from physical archives outside the workspace, and runs its complete
`pnpm run verify` command.

Names must be lower-case kebab-case. Existing targets are never overwritten.
`create . --current-dir` is accepted only in an empty directory. The focused
command does not initialize or commit Git state.

## `add` — incremental module and operation scaffolding

Add new features inside an existing Ship application with one command. Both
subcommands emit plain Zod 4 schemas, strict TypeScript, Biome-formatted files,
and colocated Vitest tests covering access control and happy-path execution.

```sh
# Create src/modules/billing/ with a starter list operation and wire src/application.ts
ship-api add module billing [--operation list] [--empty] [--access <mode>] [--no-wire]

# Add an operation under an existing module and wire src/modules/billing/module.ts
ship-api add operation billing.create-invoice [--method post] [--path /billing/invoices] \
  [--transaction none|read|write] [--access <mode>] [--no-wire]
```

Access modes accept `public`, `authenticated`, or `permission:<scope>:<action>`
(defaulting to `<module>:read` for `GET` and `<module>:write` for mutating
methods). HTTP methods and `:param` path schemas are inferred when omitted, and
existing files are never overwritten.

## Application graph commands

The graph commands load `ship.config.ts`, which must export the compiled application as a named `app` export. They operate on the same immutable graph that drives runtime execution; there is no separate route manifest to keep synchronized.

```ts
// ship.config.ts
import { defineApp } from "@sixthsummit/ship-core";
import { accountsModule } from "./src/accounts/module.js";

export const app = defineApp({ id: "example-api", modules: [accountsModule] });
```

### `check` — compile and validate

```sh
ship-api check [--app ship.config.ts] [--format human|json] [--emit [path]]
```

`check` imports the TypeScript application declaration, runs the kernel compiler, and reports every graph diagnostic. `--format json` is stable machine-readable output for CI, editors, and agents. `--emit` writes the deterministic graph to `.ship/graph.json`; pass a path after the flag to choose another destination.

Exit `0` means the graph compiled, exit `1` means the application compiler rejected it, and exit `2` means the CLI could not load or query the application. Diagnostics retain stable `SHIP_*` codes and remediation hints in both output formats.

### `inspect` — read one graph node

```sh
ship-api inspect app [id] [--format json]
ship-api inspect module <id> [--format json]
ship-api inspect operation <id> [--format json]
ship-api inspect provider <id> [--format json]
```

Inspection reports ownership, dependencies, access, the resolved transaction policy (`transaction: write serializable retry=serialization x3` when isolation or retry is declared, the mode string otherwise), transport binding, and declared failures as applicable. This is the bounded-context entry point for understanding an unfamiliar operation without reading the whole repository. The policy lives here and in `.ship/graph.json` (`ship-api check --emit`), not in the client contract, so operators and transaction ratchets read the graph.

### `affected` — project downstream impact

```sh
ship-api affected module <id> [--format json]
ship-api affected operation <id> [--format json]
ship-api affected provider <id> [--format json]
```

For a module, the command follows reverse module imports. For a provider, it follows reverse provider dependencies and then the operations that consume them. Results are sorted lists of affected modules, operations, and providers, suitable for focused tests and review scoping.

### `contract` — emit client and OpenAPI artifacts

```sh
ship-api contract \
  [--app ship.config.ts] \
  [--out .ship/contract.json] \
  [--openapi .ship/openapi.json] \
  [--openapi-title "My API"] \
  [--api-version 1.0.0] \
  [--include-server-metadata] \
  [--format human|json]
```

`--include-server-metadata` adds `x-ship-transaction` (the resolved executor policy) to every OpenAPI operation for an operator-facing document. It is off by default so a server-only change leaves the committed artifacts alone.

Both artifacts derive from the same compiled operation graph and are
deterministic for the same declarations. The files store no digest of
themselves, so two branches that change different operations merge cleanly;
the command reports the contract's SHA-256 on stdout (`fingerprint` in
`--format json`) for builds that want a label. The command writes each file
atomically and fails before writing if the output paths collide. ShipAngular
and other clients consume the client-safe manifest; API documentation and
external integrations consume the OpenAPI 3.1 projection. To verify committed
artifacts in CI, run the command and `git diff --exit-code -- .ship/`.

### `compat` — verify staggered-deployment compatibility

```sh
ship-api compat \
  --baseline .ship/baseline-contract.json \
  [--candidate .ship/contract.json] \
  [--app ship.config.ts] \
  [--format human|json]
```

Checks whether clients compiled against `--baseline` can safely call a server described by `--candidate` (or projected directly from `--app` when `--candidate` is omitted). Uses `checkContractCompatibility()` from `@sixthsummit/ship-contract/compatibility` and reports structured `SHIP_COMPAT_*` diagnostics.

Exit `0` means the candidate is identical or strictly additive, exit `1` means one or more breaking changes were detected, and exit `2` means an input file or application module was missing or malformed. Programmatic callers can import `checkContractCompat` from `@sixthsummit/ship-cli/compat`.

The `check`, `inspect`, `affected`, `contract`, and `compat` implementations are also
available programmatically from `@sixthsummit/ship-cli`. The shared inspection
core powering both the CLI and `@sixthsummit/ship-mcp-server` is exported from
`@sixthsummit/ship-cli/inspect` (`inspectCheckApp`, `listOperations`,
`inspectNode`, `inspectAffected`, `inspectContract`). Structured diagnostics
and exit classes are part of that package's typed surface. See
[MCP & agent tooling](docs/v4/tooling/agent-tooling.md) for the stdio MCP server
and lean Claude Code plugin.


## Source

- [`packages/cli/src/`](https://github.com/SixthSummit/Ship/tree/dev/packages/cli/src) — CLI command implementations
- [`packages/cli/templates/operation/`](https://github.com/SixthSummit/Ship/tree/dev/packages/cli/templates/operation) — operation-native application template

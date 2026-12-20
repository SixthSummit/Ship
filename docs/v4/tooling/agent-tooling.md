# MCP & agent tooling

ShipAPI ships operation-kernel agent tooling implementing [ADR-0020](../../rearchitecture/decisions/0020-current-architecture-agent-tooling.md). All tools inspect the compiled application graph in `ship.config.ts` directly — no running HTTP server or route registry endpoint is required.

## Shared inspection core (`@sixthsummit/ship-cli/inspect`)

Both the CLI and the MCP server share one implementation in `packages/cli/src/inspect.js`, backed by the graph traversal and error normalization in `packages/cli/src/graph.js`. Legacy route-first compatibility exports are rejected with `SHIP_CLI_UNSUPPORTED_ARCHITECTURE`.

## Operation-kernel MCP server (`@sixthsummit/ship-mcp-server`)

The MCP server exposes exactly five read-only tools over stdio:

| Tool | Purpose |
| --- | --- |
| `check_app` | Compile and validate the configured application, returning compiler errors and warnings |
| `list_operations` | Return bounded, filterable summaries including non-HTTP and inbound webhook operations |
| `inspect_node` | Inspect an `app`, `module`, `operation`, `provider`, `channel`, or `job` node with projected schemas and explicit exclusions |
| `affected` | Return declared downstream impact, followed edges, and explicit limitations |
| `get_contract` | Return a bounded, optionally filtered client contract projection and complete-contract fingerprint without writing files |

Configure the workspace and entry point at startup (defaults to the current directory and `ship.config.ts` with a named `app` export):

```sh
ship-mcp-server --workspace /path/to/app --app ship.config.ts --timeout-ms 15000 --max-output-bytes 262144
```

Equivalent environment variables: `SHIP_MCP_WORKSPACE`, `SHIP_MCP_APP`, `SHIP_MCP_TIMEOUT_MS`, and `SHIP_MCP_MAX_OUTPUT_BYTES`.

### Trusted-workspace and freshness boundary

Loading `ship.config.ts` executes application code. Inspection is not a sandbox: run `ship-mcp-server` only in a trusted workspace whose entry point is declaration-safe (no server boot, worker startup, or database connection on import). Each tool call executes in a fresh child process with timeout, cancellation, output-byte limits, and captured worker stdout/stderr so edits to transitive imports appear immediately and import-time logs never corrupt MCP stdio framing.

Tool inputs never accept file paths, shell commands, or remote URLs, and results never serialize provider instances, actor credentials, environment values, or runtime request data.

## Lean Claude Code plugin (`@sixthsummit/ship-claude-plugin`)

The plugin packages:

- One shared architecture skill: `skills/ship-operation-kernel/SKILL.md`
- Four evidence-driven slash commands: `/ship:understand`, `/ship:implement-feature`, `/ship:review`, and `/ship:qa-brief`
- `.mcp.json` wiring for `ship-mcp-server`
- Zero automatic hooks (deterministic checks live in `ship-api` and CI)

Validate locally with:

```sh
claude plugin validate --strict packages/claude-plugin
```

## Scaffolded skill in `ship-api create`

Every project created by `ship-api create` includes `.claude/skills/ship-operation-kernel/SKILL.md` (byte-for-byte identical to the plugin's skill) and references both the skill and the five MCP tools in its generated `AGENTS.md`.

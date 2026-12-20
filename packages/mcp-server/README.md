# `@sixthsummit/ship-mcp-server`

Operation-kernel MCP server for ShipAPI (ADR-0020). It reuses the shared inspection core in
`@sixthsummit/ship-cli/inspect` so CLI output and MCP output share identical graph traversal,
contract projection, and structured diagnostics.

## Tools

| Tool | Purpose |
| --- | --- |
| `check_app` | Compile the configured application and return structured errors and warnings |
| `list_operations` | Return bounded, filterable summaries including non-HTTP and webhook operations |
| `inspect_node` | Inspect an `app`, `module`, `operation`, `provider`, `channel`, or `job` node and projected schemas |
| `affected` | Return declared downstream graph impact, followed edges, and explicit limitations |
| `get_contract` | Return a bounded, optionally filtered client contract projection and complete-contract fingerprint without writing files |

All five tools are read-only, accept no file paths, shell commands, or remote URLs, and never
serialize provider instances, actor credentials, environment values, or runtime request data.

## Configuration

Configure the workspace and application entry point at server startup (defaults to the current
working directory and `ship.config.ts` with a named `app` export):

```sh
ship-mcp-server --workspace /path/to/app --app ship.config.ts --timeout-ms 15000 --max-output-bytes 262144
```

Equivalent environment variables:

- `SHIP_MCP_WORKSPACE`
- `SHIP_MCP_APP`
- `SHIP_MCP_TIMEOUT_MS`
- `SHIP_MCP_MAX_OUTPUT_BYTES`

## Trusted-workspace and freshness model

Loading `ship.config.ts` executes application module code. Inspection is not a sandbox: run this
server only inside a trusted workspace whose `ship.config.ts` is declaration-safe (no server boot,
worker startup, or database connection on import). Each tool call executes inside a fresh bounded
child process with timeout, cancellation, and stdout isolation so edits to transitive imports are
reflected immediately and noisy imports never corrupt MCP stdio framing.

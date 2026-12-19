---
"@sixthsummit/ship-cli": minor
"@sixthsummit/ship-mcp-server": minor
"@sixthsummit/ship-claude-plugin": minor
---

Land ADR-0020 operation-kernel agent tooling:

- **`@sixthsummit/ship-cli`:** Added the shared `@sixthsummit/ship-cli/inspect` core (`inspectCheckApp`, `listOperations`, `inspectNode`, `inspectAffected`, `inspectContract`), added `SHIP_CLI_UNSUPPORTED_ARCHITECTURE` rejection for route-first legacy exports, and bundled `.claude/skills/ship-operation-kernel/SKILL.md` in `ship-api create`.
- **`@sixthsummit/ship-mcp-server`:** New stdio MCP server built on `@modelcontextprotocol/server` exposing exactly five read-only tools (`check_app`, `list_operations`, `inspect_node`, `affected`, `get_contract`) with fresh per-call worker isolation, stdout separation, timeout, cancellation, and bounded output.
- **`@sixthsummit/ship-claude-plugin`:** New lean Claude Code plugin packaging the shared `ship-operation-kernel` skill, four evidence-driven commands (`/ship:understand`, `/ship:implement-feature`, `/ship:review`, `/ship:qa-brief`), `.mcp.json` wiring for `ship-mcp-server`, and zero automatic hooks.

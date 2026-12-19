# `@sixthsummit/ship-claude-plugin`

Lean Claude Code plugin for the ShipAPI operation kernel (ADR-0020). It contains:

- One shared architecture skill (`skills/ship-operation-kernel/SKILL.md`), mirrored verbatim into
  `ship-api create` projects at `.claude/skills/ship-operation-kernel/SKILL.md`.
- Four evidence-driven slash commands: `/ship:understand`, `/ship:implement-feature`,
  `/ship:review`, and `/ship:qa-brief`.
- MCP server wiring (`.mcp.json`) targeting `@sixthsummit/ship-mcp-server` (`ship-mcp-server`).
- Zero automatic hooks. Deterministic checks belong in `ship-api` and CI.

## Usage

Install `@sixthsummit/ship-mcp-server` and this plugin in your project, or run locally against a
checkout:

```sh
claude --plugin-dir path/to/packages/claude-plugin
```

Validate the plugin layout strictly:

```sh
claude plugin validate --strict path/to/packages/claude-plugin
```

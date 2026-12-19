---
description: Inspect a ShipAPI operation-kernel application using check_app, list_operations, inspect_node, affected, and get_contract.
---

Use the `ship-operation-kernel` skill to understand the target area of this ShipAPI application:

1. Call `check_app` (or run `pnpm ship-api check --format json`) to confirm the graph compiles and surface warnings.
2. Call `list_operations` to locate relevant HTTP, non-HTTP, job, or webhook operations.
3. Call `inspect_node` for each relevant module, operation, provider, channel, or job, and note any excluded contract projections.
4. Call `affected` before proposing changes to shared nodes; state explicitly that it tracks declared graph edges only.
5. Read only the relevant module source files and colocated tests, then summarize findings concisely.

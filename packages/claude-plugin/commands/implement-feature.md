---
description: Implement a feature in a ShipAPI operation-kernel application using ship-api add and explicit operation boundaries.
---

Use the `ship-operation-kernel` skill to design and implement the requested feature:

1. Inspect the existing graph with `check_app` and `inspect_node` (or `pnpm ship-api inspect`).
2. Scaffold new modules or operations with `pnpm ship-api add module <module-id>` or `pnpm ship-api add operation <module-id>.<operation-name>`.
3. Declare plain Zod 4 schemas (with `@sixthsummit/ship-contract/schema` wire/date helpers when needed), explicit `errors`, `access`, `transaction`, tenant scopes, dependencies, and effects.
4. Wire unit-of-work, outbox, and shared stack presets (`createShipPostgresStack`, `createShipRedisStack`) where needed.
5. Add focused colocated Vitest tests covering access control, error paths, and happy-path execution.
6. Run `pnpm run verify` and report exact results.

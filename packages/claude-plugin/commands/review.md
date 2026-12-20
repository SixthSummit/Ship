---
description: Review a diff in a ShipAPI operation-kernel application with deterministic graph evidence separated from reviewer judgment.
---

Use the `ship-operation-kernel` skill to review the current diff:

1. Inspect `git diff` and run `check_app` (or `pnpm ship-api check --format json`).
2. Run `affected` (or `pnpm ship-api affected`) for every modified shared module, operation, or provider.
3. Audit authorization, tenant predicates, transaction boundaries and rollback safety, idempotency, declared effects, and client contract exclusions.
4. Output findings in two distinct sections:
   - **Deterministic findings:** compiler diagnostics, type/lint/test failures, and declared graph impact.
   - **Reviewer judgments:** behavioral risks, missing tests, and design suggestions grounded in exact file lines.

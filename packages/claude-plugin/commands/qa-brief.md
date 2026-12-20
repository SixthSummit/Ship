---
description: Prepare an evidence-based verification summary and QA brief for a ShipAPI change.
---

Use the `ship-operation-kernel` skill to prepare a verification and QA brief from observed evidence:

1. Inspect `git status`, `git diff --stat`, and affected operations via `affected` (or `pnpm ship-api affected`).
2. Run relevant checks (at minimum `pnpm run verify` when preparing a PR handoff).
3. Produce a concise brief covering:
   - Scope of changed operations and contracts (including `get_contract` fingerprint when relevant).
   - Exact commands executed and observed pass/fail outcomes.
   - Manual verification steps grounded in real operation IDs and HTTP paths.
   - Explicitly labeled untested scenarios and limitations.

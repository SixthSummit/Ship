---
"@sixthsummit/ship-angular": major
"@sixthsummit/ship-observability-otel": major
---

v5 clean-slate break: remove legacy v4 compatibility packages and entrypoints.

- Removed `@sixthsummit/ship-api`, `@sixthsummit/ship-api-mcp-server`, `@sixthsummit/ship-api-claude-plugin`, and source-copied `modules/` and `libraries/`.
- Removed `@sixthsummit/ship-angular/hono-v4` and `@sixthsummit/ship-angular/legacy-rest` compatibility entrypoints.
- Updated `@sixthsummit/ship-observability-otel` default `TRACER_NAME` from `@sixthsummit/ship-api` to `@sixthsummit/ship-core`.

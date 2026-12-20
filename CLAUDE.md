# Ship

pnpm + Turborepo monorepo for **ShipAPI** (`packages/kernel`, published as `@sixthsummit/ship-core`, plus focused adapter and capability packages under `packages/`) and **ShipAngular** (`packages/angular`, published as `@sixthsummit/ship-angular`).

The v5 clean break removed the legacy route-first compatibility layer (`@sixthsummit/ship-api`, `modules/`, `libraries/`, legacy MCP/plugin packages, and Angular's `/hono-v4` and `/legacy-rest` entrypoints). Use the operation kernel everywhere. Docs sites live in `apps/docs/` and `apps/angular-docs/`, projected from `docs/` and `angular/docs/`. Never name customers or their products in this public repository.

For Angular-specific work, also read `angular/AGENTS.md`.

@AGENTS.md

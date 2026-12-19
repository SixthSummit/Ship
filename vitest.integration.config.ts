import { defineConfig } from "vitest/config";

/**
 * Root integration-test config — covers `*.integration.test.ts` across the
 * packages tree.
 *
 * Kept separate from the unit config (`vitest.config.ts`, which *excludes*
 * `*.integration.test.ts`) because these spin up Docker containers via
 * `@testcontainers/*`; each container start adds a few seconds, so they run
 * on demand or in the dedicated CI integration job — not the fast,
 * Docker-free `pnpm test` loop.
 *
 * Run via:
 *   pnpm run test:integration        (Docker daemon required)
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/*/src/**/*.integration.test.ts"],
    exclude: ["node_modules/**", "**/node_modules/**", "packages/*/lib/**"],
    globals: true,
    // Container start + push-schema is ~5–15 s cold, ~3 s warm; the default
    // 5 s vitest hook timeout would flake the first run on most machines.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});

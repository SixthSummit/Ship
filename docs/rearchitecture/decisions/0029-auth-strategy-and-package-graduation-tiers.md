# ADR-0029: Auth strategy, package graduation tiers, and `@sixthsummit/ship-auth-clerk`

- **Status:** Proposed
- **Date:** 2026-12-20
- **Scope:** Core vs. opt-in extension graduation tiers (two-consumer rule), keep/wrap/archive dispositions for `@sixthsummit/ship-auth-credentials`, `@sixthsummit/ship-rich-text`, and `@sixthsummit/ship-console`, and the scoped design specification for `@sixthsummit/ship-auth-clerk`
- **Related:** [ADR-0004](./0004-credential-actor-and-access-boundary.md) · [ADR-0012](./0012-v4-replacement-and-release-boundary.md) · [ADR-0022](./0022-declared-managed-storage.md) · [ADR-0024](./0024-kernel-ops-console.md) · [ADR-0025](./0025-first-party-credential-auth.md) · [ADR-0026](./0026-declared-rich-text-fields.md) · [ADR-0028](./0028-kernel-extension-spi.md)

## Context

After extracting product batteries out of `@sixthsummit/ship-core` via the [ADR-0028](./0028-kernel-extension-spi.md) `KernelExtension` SPI, the monorepo carries several substantial optional packages whose ongoing security and maintenance cost far exceeds the thin core adapters. Measuring non-test source lines under each package's `src/` directory highlights the imbalance:

| Package | Version | Non-test API LOC | Angular counterpart | Non-test Angular LOC |
| --- | --- | ---: | --- | ---: |
| `@sixthsummit/ship-auth-firebase` | `1.1.1` | 268 (2 files; `index.ts`: 234) | `@sixthsummit/ship-angular/firebase-auth` | 220 (2 files) |
| `@sixthsummit/ship-auth-credentials` | `0.2.0` | 6,774 (26 files; 6,410 excl. `conformance.ts`) | `@sixthsummit/ship-angular/credential-auth` | 1,457 (11 files) |
| `@sixthsummit/ship-rich-text` | `0.1.0` | 3,027 (10 files) | `@sixthsummit/ship-angular/rich-text` | 827 (8 files) |
| `@sixthsummit/ship-console` | `0.2.0` | 1,735 (10 files) | `@sixthsummit/ship-angular/console` | 1,516 (15 files) |

Three operational realities motivate a formal tiering and auth-strategy decision before cutting v5:

1. **Managed auth dominates new adoption.** Most consumers select a managed identity provider (for example Firebase Auth or Clerk) and only need a thin credential-extraction and token-verification adapter implementing [ADR-0004](./0004-credential-actor-and-access-boundary.md). Ship ships a 268-LOC Firebase adapter today, but has no Clerk adapter.
2. **Custom credential auth carries disproportionate security surface.** `@sixthsummit/ship-auth-credentials` owns ~6.4k non-conformance LOC (plus 1.5k Angular LOC) covering password hashing, email verification, lockout, opaque sessions, cookie/CSRF handling, session rotation, password reset, change-email, TOTP MFA, recovery codes, and seven database tables. Security-critical identity infrastructure should not be maintained in-house when a dedicated library (such as Better Auth) owns those primitives.
3. **Single-consumer extensions should not govern core releases.** `@sixthsummit/ship-rich-text` and `@sixthsummit/ship-console` are well-tested, self-contained optional capabilities, but holding them in the same stability commitment as `@sixthsummit/ship-core` slows breaking-release coordination and creates premature SemVer locks.

## Decision

### 1. Package graduation tiers (two-consumer rule)

Packages in the Ship monorepo belong to one of two tiers:

- **Core / Stable Tier (`1.0+`, v5 `2.0.0`):** `@sixthsummit/ship-core`, `@sixthsummit/ship-hono`, `@sixthsummit/ship-drizzle`, `@sixthsummit/ship-contract`, `@sixthsummit/ship-auth-firebase`, `@sixthsummit/ship-observability-otel`, `@sixthsummit/ship-testing`, `@sixthsummit/ship-cli`, and (once shipped and validated) `@sixthsummit/ship-auth-clerk`. Core packages carry full SemVer guarantees and gate major Ship releases.
- **Opt-In Extension Tier (`0.x`):** Capabilities that do not yet satisfy the **two-consumer graduation rule** — two independent production consumers running the package through exact-pin upgrades and reporting operational feedback — remain on `0.x`. Opt-in packages are released independently on demand, accept breaking changes on minor bumps (`0.x` → `0.(x+1)`), and never block a core release.

> **Release reconciliation note:** The pending v5 Changesets have been reconciled with this tiering policy: the nine existing `0.x` opt-in/extracted packages use `minor` bumps (staying on `0.x`), the five newly created or renamed unpublished packages start at `0.0.0` and release at `0.1.0`, and all eight existing `1.x` core packages bump to `2.0.0` (with `@sixthsummit/ship-angular` at `6.0.0`).

### 2. Keep / wrap / archive audit

| Package | Disposition | Rationale & Trigger |
| --- | --- | --- |
| `@sixthsummit/ship-auth-credentials` (and `/credential-auth`) | **Park (maintenance-only) → Wrap replacement** | Keep in `0.x` for security fixes and critical bug fixes only; stop adding new authentication features in-house. When a consumer requires self-hosted PostgreSQL authentication with no managed vendor, introduce a thin `@sixthsummit/ship-auth-better-auth` adapter wrapping Better Auth behind `defineActorResolver` and `defineHonoCredentialAdapter` instead of expanding the custom 6.8k-LOC implementation. Revisit archival once no active consumer depends on `ship-auth-credentials`. |
| `@sixthsummit/ship-rich-text` (and `/rich-text`) | **Keep in `0.x` opt-in tier** | Cleanly separated outside the kernel via [ADR-0028](./0028-kernel-extension-spi.md) with zero third-party runtime dependencies and a self-contained XSS corpus. Do not promote to `1.0+` until two independent consumers run it in production. **Archive trigger:** if it remains at fewer than two independent consumers after two minor release cycles, move it to maintenance-only / archive. |
| `@sixthsummit/ship-console` (and `/console`) | **Keep in `0.x` opt-in tier** | Composes declared operations over optional adapter introspection behind `console.operate` ([ADR-0024](./0024-kernel-ops-console.md)) without coupling into `@sixthsummit/ship-core`. Do not block core releases on console changes; graduate to `1.0+` only after meeting the two-consumer rule. |

### 3. Scoped specification for `@sixthsummit/ship-auth-clerk`

When approved for implementation, add `@sixthsummit/ship-auth-clerk` as a thin Core/Adapter package (~250–350 non-test LOC) mirroring `@sixthsummit/ship-auth-firebase` (`packages/auth-firebase/src/index.ts`):

- **Dependencies:**
  - `peerDependencies`: `@sixthsummit/ship-core` (`workspace:^`), `@sixthsummit/ship-hono` (`workspace:^`).
  - `dependencies`: `@clerk/backend` (verified server-side JWT/session verification via `verifyToken`; no custom JWT cryptography and no unverified `decodeJwt` fallback).
- **Exports (single `.` entrypoint):**
  - `clerkBearerCredentials(options?)` — returns `HonoCredentialAdapter<ClerkCredential>`. Extracts strict `Authorization: Bearer <token>` headers, enforces a configurable `maxTokenLength` defaulting to `8_192`, and supports `forwardedAuthorization: "disabled" | "fallback" | "prefer"` (default `"disabled"`).
  - `clerkActorResolver(options)` — returns `ActorResolver<ClerkCredential>`. Validates options eagerly, verifies tokens via an injectable `ClerkTokenVerifier` (or `@clerk/backend`'s `verifyToken` configured with explicit `secretKey` or `jwtKey` and optional `authorizedParties`), maps verification failures cleanly to `{ ok: false, reason: "invalid-credential" }` vs. network/abort/resolver failures to `{ ok: false, reason: "unavailable" }`, emits `operationIdentity({ provider: "clerk", subject: claims.sub })`, and delegates account/tenant/permission construction to the consumer's `resolveActor(request)` callback.
  - `clerkAuthentication(options)` — composes `{ credentials, actors }` for `createHonoAdapter({ auth })`.
- **Optional `__session` cookie support:**
  - Disabled by default (bearer-only initially to match the Firebase adapter boundary). If cookie extraction for Clerk's `__session` cookie is enabled explicitly, the adapter must declare `requires` with a CSRF `preValidationPolicy` on `HonoCredentialAdapter` (matching the enforcement pattern in `@sixthsummit/ship-hono`) so cookie-mode Clerk sessions cannot be mounted without CSRF protection.
- **Security invariants:**
  - Require explicit `secretKey`, `jwtKey`, or injected `verifier`; never read ambient `process.env` silently inside the library or accept `verifier` together with raw keys.
  - Enforce `authorizedParties` when supplied and reject malformed or oversized tokens before verification.
  - Never fall back to unverified JWT payloads under any error or configuration path.
  - Preserve the ADR-0004 separation: `actor === null` yields `{ ok: true, identity }` on `public`/`optional-identity` operations and `{ ok: false, reason: "forbidden" }` on protected operations.
- **Testing:**
  - Unit tests using an injected `ClerkTokenVerifier` covering bearer parsing, `maxTokenLength`, `forwardedAuthorization` policies, missing/malformed/expired/invalid vs. unavailable/aborted error mapping, `authorizedParties` forwarding, `resolveActor` returning `null`/throwing/invalid values, cookie CSRF requirement (if enabled), and identity derivation.
- **Out of scope for initial implementation:**
  - Defer any `@sixthsummit/ship-angular/clerk-auth` browser bridge until a consumer confirms frontend integration needs (Clerk's JS SDK and token acquisition patterns differ from Firebase's).
  - Do not bundle webhook handlers (consumers can compose Clerk webhook verification on top of `@sixthsummit/ship-webhooks`).

## Consequences

- Core Ship releases stay focused on lean, high-demand packages (`ship-core`, `ship-hono`, `ship-drizzle`, `ship-contract`, `ship-cli`, `ship-testing`, `ship-observability-otel`, and thin managed-auth adapters).
- Engineering effort avoids maintaining a bespoke identity platform (`ship-auth-credentials`) while keeping existing consumers on a predictable maintenance-only lane and preserving a clear Better Auth wrapper path for self-hosted deployments.
- Single-consumer extensions (`rich-text`, `console`) remain available and isolated under the [ADR-0028](./0028-kernel-extension-spi.md) SPI without prematurely locking SemVer `1.0` contracts.
- Implementation of `@sixthsummit/ship-auth-clerk` is scoped to ~250–350 LOC in a dedicated follow-up PR with no changes to `@sixthsummit/ship-core`.

## Rejected alternatives

- **Continue expanding `@sixthsummit/ship-auth-credentials` as the primary self-hosted auth stack:** Maintaining custom password, MFA, lockout, session-rotation, cookie, and audit flows consumes disproportionate review and security-response bandwidth compared to wrapping a dedicated library like Better Auth.
- **Delete `ship-auth-credentials`, `ship-rich-text`, or `ship-console` immediately in v5:** Removes working, tested, SPI-isolated packages prematurely before a replacement wrapper or consumer migration is completed.
- **Promote every extracted package to `1.0.0` alongside v5:** Violates the two-consumer graduation rule and forces full SemVer stability commitments onto single-consumer extensions.
- **Implement `@sixthsummit/ship-auth-clerk` and `@sixthsummit/ship-auth-better-auth` in this ADR PR:** Mixes architectural policy with new runtime dependencies and unapproved package onboarding; keeping this ADR focused lets maintainers approve the strategy before implementation and npm trusted-publisher setup.

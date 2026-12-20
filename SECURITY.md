# Security Policy

## Reporting a vulnerability

**Do not open a public GitHub issue for vulnerabilities.**

Email `team@sixthsummit.io` with:

- A description of the issue
- Steps to reproduce (or a minimal reproduction repo)
- The affected package and version (for example `@sixthsummit/ship-core`, `@sixthsummit/ship-hono`, `@sixthsummit/ship-angular`, or an optional adapter package)
- The impact you've observed or believe is possible

You'll get an acknowledgement within 5 business days. We aim to triage and respond with a remediation plan within 14 days; complex issues may take longer, in which case we'll communicate the timeline.

If you don't hear back within 5 business days, please email again — messages occasionally get filtered.

## Scope

In scope:

- Published ShipAPI operation-kernel, transport, contract, database, capability, and CLI packages under `packages/`
- `@sixthsummit/ship-angular` (`packages/angular/`) and its secondary entrypoints
- The operation scaffold templates in `packages/cli/templates/operation/` and `packages/angular/templates/default/`

Out of scope:

- **Apps built with ShipAPI** — the framework is a dependency; vulnerabilities in your app's code, configuration, or deployment are out of scope. Report those to the app's maintainers.
- **Transitive vulnerabilities in dependencies we cannot patch** — if a CVE lives in a third-party package, file it with that package's maintainers. We track high/critical findings via `audit-ci` and pin overrides where feasible; some pre-existing transitive findings are documented in [`docs/V4_STATUS.md`](docs/V4_STATUS.md).
- **Self-hosted deployment misconfigurations** — exposed `/dev/routes` in production, missing rate-limit middleware, weak `JWT_SIGNING_KEY`, etc. The framework documents the secure defaults; consumers are responsible for their own configuration.

## Supported versions

Each package carries an independent version under `@sixthsummit`. Only the latest published version of each package receives security fixes. Legacy v4 compatibility packages (`@sixthsummit/ship-api`, `@sixthsummit/ship-api-mcp-server`, `@sixthsummit/ship-api-claude-plugin`) were removed in v5.

## No bounty program (yet)

We don't run a paid bounty program during the alpha. We will credit researchers in release notes (with permission) and acknowledge significant disclosures publicly when fixes ship.

## Disclosure

We aim for **coordinated disclosure**: we'll work with you on a timeline that gives users time to upgrade before details are public. The default window is 90 days from initial report to public disclosure, unless the issue is being actively exploited or you have other constraints.

## Security-related conventions

- **Validated configuration** — validate environment variables at process startup with no hardcoded secrets or unsafe fallbacks. Never commit `.env` files.
- **Explicit operation access policies** — every operation declares its access requirement (`public`, `optional-identity`, `authenticated`, or `permission`); direct execution and HTTP enforce the same check.
- **Isolated runtime audit** — `pnpm run audit:runtime` hard-fails on high/critical findings in the published ShipAPI runtime dependency closure.

If you find a deviation from these defaults in framework or template code, that's a security-relevant bug; please report it via the channel above.

### Inbound webhooks (operation kernel)

Webhooks declared with `defineWebhook` (`@sixthsummit/ship-core`, [ADR-0018](docs/rearchitecture/decisions/0018-inbound-webhook-operations.md)) follow a fixed order that the transport cannot reorder: bounded exact bytes, verifier, provider actor, idempotency claim, then handler or durable receipt. Verification failures answer `401 WEBHOOK_VERIFICATION_FAILED` with no body echo and no stack; store outages answer `503` with `Retry-After` rather than accepting a delivery into memory. Verifiers declare `guarantees: { signature, freshness, replay }` so a scheme's limits are graph-visible; the shared-secret verifier declares all three `false` and must only be used over HTTPS with a dedicated, rotatable secret. URL-signing schemes (Twilio) are verified against the declared `publicBaseUrl`, never the incoming `Host`. Stored events never contain `Authorization`, `Cookie`, or verifier-declared sensitive headers, and the framework never logs raw webhook bodies. A verification bypass, a replay accepted outside the declared idempotency window, or a canonical-URL derivation from request headers is a security-relevant bug.

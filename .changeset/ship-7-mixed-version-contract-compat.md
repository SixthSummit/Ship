---
"@sixthsummit/ship-contract": minor
"@sixthsummit/ship-cli": minor
---

Add mixed-version and staggered-deployment contract compatibility checking (SHIP-7):

- `@sixthsummit/ship-contract/compatibility`: exports `checkContractCompatibility()` with zero Node, Zod, or server dependencies, classifying contract differences as `additive` or `breaking` with stable `SHIP_COMPAT_*` diagnostics.
- `@sixthsummit/ship-cli`: adds the `ship-api compat --baseline <path> [--candidate <path> | --app <path>]` command and `@sixthsummit/ship-cli/compat` export (`checkContractCompat`), exiting `1` when breaking changes are detected.
- Joint conformance and runtime test suites now verify older compiled clients and ShipAngular adapters against newer additive API servers in Node and Chromium.

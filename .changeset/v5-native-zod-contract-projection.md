---
"@sixthsummit/ship-contract": minor
"@sixthsummit/ship-cli": patch
---

Use native Zod 4 contract projection by default and add composable wire/date helpers:

- Added `wireSchema()`, `isoDateTimeString()`, `isoDateTimeCodec()`, and `isoDateString()` to `@sixthsummit/ship-contract/schema` so individual `Date` or transformed fields compose inside `z.object(...)` without wrapping the parent object in `contractSchema()`.
- Exported browser-safe `dateIsoCodec` from `@sixthsummit/ship-contract` for consumers opting into `codec: "date.iso"`.
- Documented `contractSchema()` strictly as an escape hatch for non-Zod Standard Schema vendors or top-level binary/opaque/named-codec values.
- Removed redundant `contractSchema()` wrapping from the `ship-api create` operation template (`health.operation.ts`) and updated its agent guide.

---
"@sixthsummit/ship-core": major
"@sixthsummit/ship-webhooks": major
"@sixthsummit/ship-mail": major
"@sixthsummit/ship-storage": major
"@sixthsummit/ship-rich-text": major
"@sixthsummit/ship-hono": major
"@sixthsummit/ship-drizzle": major
"@sixthsummit/ship-contract": major
"@sixthsummit/ship-cli": major
"@sixthsummit/ship-console": major
"@sixthsummit/ship-auth-credentials": major
"@sixthsummit/ship-cache-redis": major
"@sixthsummit/ship-jobs-bullmq": major
"@sixthsummit/ship-realtime-socketio": major
"@sixthsummit/ship-observability-otel": major
"@sixthsummit/ship-testing": major
"@sixthsummit/ship-cache": minor
"@sixthsummit/ship-jobs": minor
"@sixthsummit/ship-realtime": minor
---

Extract the seven product batteries (`cache`, `jobs`, `realtime`, `webhooks`, `mail`, `storage`, `rich-text`) out of `@sixthsummit/ship-core` into owning packages registered through the ADR-0028 `KernelExtension` SPI.

- Adds `@sixthsummit/ship-cache` (`cacheExtension`, `cacheOperation`, `withCache`, `readOperationCacheGraph`, `readCacheResult`), `@sixthsummit/ship-jobs` (`jobsExtension`, `readJobGraph`, `readJobWorkers`), and `@sixthsummit/ship-realtime` (`realtimeExtension`, `moduleChannels`, `operationPublishes`, `readRealtimeGraph`).
- Absorbs the kernel modules into `@sixthsummit/ship-webhooks` (`webhooksExtension`), `@sixthsummit/ship-mail` (`mailExtension`, `moduleMailers`, `readMailGraph`), `@sixthsummit/ship-storage` (`storageExtension`, `moduleAttachments`, `operationAttachments`, `readStorageGraph`), and `@sixthsummit/ship-rich-text` (`richTextExtension`, `moduleRichText`, `readRichTextGraph`).
- Removes product-feature slots, dependency branches, graph projections, and execution branches from `@sixthsummit/ship-core` (`packages/kernel/src/*.ts` non-test: 9,166 lines across 17 files).
- `@sixthsummit/ship-contract` lifts `ship.realtime`, `ship.storage`, `ship.mail`, `ship.rich-text`, and `ship.cache` extension projections onto existing v1 `ClientContract` / `ClientContractOperation` fields with zero battery imports.
- `@sixthsummit/ship-hono` and `@sixthsummit/ship-drizzle` keep zero runtime imports of battery packages (optional peers + `import type` / structural guards only).
- Keeps the 22-package API workspace strictly acyclic across `dependencies`, `devDependencies`, and `peerDependencies`.

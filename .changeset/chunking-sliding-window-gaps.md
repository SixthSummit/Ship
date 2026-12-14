---
"@sixthsummit/ship-api": patch
---

Stop the chunking library's sliding window strategy from dropping text. When a chunk was shortened to end at a paragraph or sentence boundary, the next window still started a full `maxTokens - overlapTokens` after the previous window's start, so the text between the cut and the next window appeared in no chunk. The next window now starts `overlapTokens` before the end of the emitted chunk.

---
"@foreverworks/mcp-bucharest-transit": minor
---

bucharest-transit also runs as a Cloudflare Worker (`src/worker.ts`), the public server with the same tools. The Worker never parses the GTFS feed: `scripts/build-data.ts` indexes it once and writes a binary snapshot with a pointer to it, and the Worker loads that from R2. Nothing changes for the npm package.

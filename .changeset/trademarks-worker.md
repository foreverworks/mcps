---
"@foreverworks/mcp-trademarks": minor
---

trademarks' `search` toolset also runs as a Cloudflare Worker (`src/worker.ts`): health, search_marks and get_mark on USPTO's search, with EUIPO only when its credentials are set, and USPTO paced at one request a second across every isolate through the kit's shared pacer when the Worker binds `MCP_PACER`. Each `workers-*` release of this repository carries `trademarks.mjs`, its settings `trademarks.json` and their SHA-256 sums. Nothing changes for the npm package.

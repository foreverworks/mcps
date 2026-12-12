---
"@foreverworks/mcp-romania-companies": minor
---

romania-companies also runs as a Cloudflare Worker (`src/worker.ts`), the public server with the same tools. The Worker never downloads or builds the open data: a scheduled job imports `scripts/build-data.ts`'s SQL export into one of two D1 databases and moves a pointer in R2 to it, and the Worker follows the pointer. ANAF's web services are paced through the kit's shared pacer on Workers. Nothing changes for the npm package.

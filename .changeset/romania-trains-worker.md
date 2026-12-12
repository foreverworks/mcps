---
"@foreverworks/mcp-romania-trains": minor
---

romania-trains also runs as a Cloudflare Worker (`src/worker.ts`), the public server with the same tools. The Worker never reads the timetable XML: `scripts/build-data.ts` reads it once and writes a snapshot with a pointer to it, and the Worker loads that from R2. A build where any timetable file fails exits non-zero, so it never replaces a complete snapshot. Nothing changes for the npm package.

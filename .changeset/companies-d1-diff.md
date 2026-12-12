---
"@foreverworks/mcp-romania-companies": minor
---

`scripts/build-data.ts` writes a D1 database's later builds as a diff: given the state of the build the database holds (`--previous`), it writes only the rows that changed, on ids that stay from build to build, and triggers keep the full-text tables in step. The first load still writes every row. The tools answer as before.

---
"@foreverworks/mcp-romania-companies": minor
---

The queries run behind an async SQL port with two adapters, the attached SQLite files (as before) and a Cloudflare D1 database, and `scripts/build-data.ts` exports the built data as SQL for D1. For the library this changes one thing: `searchCompanies`, `findPerson`, `findCaen` and `health` now return a promise, like `company` and `financials` already did. The tools answer as before.

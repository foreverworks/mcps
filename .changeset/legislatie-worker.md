---
"@foreverworks/mcp-legislatie": minor
---

legislatie also runs as a Cloudflare Worker (`src/worker.ts`), hosted at https://mcp.foreverworks.com/legislatie. It answers from a nightly copy of the portal, the public dataset foreverworks/surse-oficiale-ro, which holds the codes and the main fiscal, accounting, e-invoicing and company acts with their earlier consolidations. Its tools have the same names. `codes` lists every act held, `search_acts` searches those, an act can be named by its number ("OUG 44/2008"), and each answer says when the copy was last compared with the portal (`checked_at`) and what the copy may lack. `scripts/build-data.ts` builds the copy. Nothing changes in the server that runs on Node: it reads any act from the live portal, as before.

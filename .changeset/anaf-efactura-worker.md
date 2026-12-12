---
"@foreverworks/mcp-anaf-efactura": minor
---

anaf-efactura also runs as a Cloudflare Worker (`src/worker.ts`) for its toolsets that need no ANAF grant, `registry,documents`: the VAT registry lookup, `build_invoice`, `validate_invoice`, `parse_invoice`, `invoice_pdf` and `verify_signature`. The Worker refuses to start with any other toolset. Each `workers-*` release of this repository carries `anaf-efactura.mjs`, its settings `anaf-efactura.json` and their SHA-256 sums. The seal check names a certificate's organizationIdentifier the same way on Workers as on Node; a seal that does not pass the local check is sent to ANAF, as before. Nothing else changes for the npm package.

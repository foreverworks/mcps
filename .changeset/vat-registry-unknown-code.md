---
"@foreverworks/mcp-romania-companies": patch
---

The VAT registry lookup (`lookupVat`, `makeVatLookup`, `vatStatus` and the `vat_status` tool) no longer fails when none of the codes asked are known to ANAF. ANAF answers that request with HTTP 404 and the usual body (`found` empty, `notFound` listing the codes); it is now read as the answer it is, so the codes come back in `notFound`. A 404 with any other body (an HTML page, nothing, another JSON shape) is still a failure.

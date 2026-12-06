---
"@foreverworks/mcp-romania-companies": patch
---

The company data is now a library as well as a server. `@foreverworks/mcp-romania-companies/library` exports `makeCompaniesClient`, which takes its state directory, clock and fetch as options, reads no environment variable and holds nothing global, so several clients with different state directories can share a process. It answers company lookups, search, people, financials, CAEN classes, VAT status and the health of the data, and starts, refreshes and stops the data schedule on request. `lookupVat` and `makeVatLookup` read ANAF's VAT registry on a given day with no state directory at all and report when the registry was read. No tool changes, and every tool is still `read`.

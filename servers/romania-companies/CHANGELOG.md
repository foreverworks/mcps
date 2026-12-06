# @foreverworks/mcp-romania-companies

## 0.1.1

### Patch Changes

- Published through npm's trusted publishing: from this version on, each release names GitHub Actions as its publisher, with a provenance statement that ties the package to the commit it was built from.

## 0.1.0

The first release. Romanian companies from free official open data, with no account and no key: look a company up by fiscal code (CUI) or trade register number and get its identity, statuses, CAEN activities, the people who run it and every balance sheet it filed since 2008; search companies by name, activity, county or locality; find the companies a person runs by their name; read a company's financial history with year-over-year change; and check up to 100 fiscal codes in ANAF's VAT registry at once. The register comes from ONRC's monthly snapshots and the statements from the Ministry of Finance, both on data.gov.ro and kept on disk; VAT status and the newest balance sheets come live from ANAF. Every tool reads; none is `money`.

The company data is also a library. `@foreverworks/mcp-romania-companies/library` exports `makeCompaniesClient`, which takes its state directory, clock and fetch as options, reads no environment variable and holds nothing global, so several clients with different state directories can share a process. It answers company lookups, search, people, financials, CAEN classes, VAT status and the health of the data, and starts, refreshes and stops the data schedule on request. `lookupVat` and `makeVatLookup` read ANAF's VAT registry on a given day with no state directory at all and report when the registry was read.

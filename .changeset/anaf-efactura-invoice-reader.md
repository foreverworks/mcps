---
"@foreverworks/mcp-anaf-efactura": minor
---

The library (`@foreverworks/mcp-anaf-efactura/library`) exports `viewInvoiceXml`, the reader behind `parse_invoice`: give it the XML text of a UBL invoice or credit note and it answers the parties, lines, VAT breakdown, totals and payment terms as plain JSON, every value as the document writes it, or says why the document cannot be read. The types it returns (`InvoiceViewReading`, `InvoiceView`, `LineView`, `PartyView`, `VatBreakdown`) are exported too. The server is unchanged.

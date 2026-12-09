---
"@foreverworks/mcp-anaf-efactura": minor
---

The library (`@foreverworks/mcp-anaf-efactura/library`) exports `buildInvoice`, the builder behind `build_invoice`: give it an invoice's fields and it answers the CIUS-RO UBL file as text with its size and SHA-256, the totals, the invoice read back as a filing will describe it, and `extern: true` for a buyer outside Romania. It is pure: no ANAF account, no grant, no network, no file written. An invoice that would be refused throws an input error naming every problem at once. The input type (`BuildInvoiceInput`) and `InvoiceFacts` are exported too. The server's tools are unchanged.

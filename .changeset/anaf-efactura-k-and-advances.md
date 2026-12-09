---
"@foreverworks/mcp-anaf-efactura": minor
---

`build_invoice` (and the library's `buildInvoice`) writes intra-community supplies of goods and final invoices that deduct several advances. VAT category `K` takes a `delivery_address` (its country, plus the street, city and county CIUS-RO asks for once there is an address) and the `delivery_date` or `invoice_period`, writes them as `cac:Delivery` with a `cac:DeliveryLocation`, and refuses what EN 16931 and CIUS-RO would: both VAT ids (BR-IC-02), the delivery date or period (BR-IC-11), the deliver-to country (BR-IC-12), a rate of 0, with `VATEX-EU-IC` as the default exemption. `preceding_invoices` takes a list and writes one `cac:BillingReference` per item, in order; the single `preceding_invoice` still works and writes the same file, and giving both is refused. Dates must now be real calendar days. Amounts stay decimal strings throughout.

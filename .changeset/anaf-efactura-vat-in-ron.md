---
"@foreverworks/mcp-anaf-efactura": minor
---

`build_invoice` (and the library's `buildInvoice`) takes an optional `vat_in_ron`: the whole VAT in RON of an invoice in another currency, as a decimal string, for a caller whose books already hold that figure. Without it the file states the VAT total converted once at `vat_exchange_rate`, exactly as before. Books that convert and round each VAT rate separately can reach a sum 0.01 or so apart; give it and the file, and `totals.vatInRon`, state your figure. It is refused on an invoice in RON, with more than two decimals, or further from the converted total than that rounding explains (half a ban, 0.005 RON, per rate with VAT, and half for the total).

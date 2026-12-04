---
"@foreverworks/mcp-airbnb": patch
---

Prices shown with a word instead of a symbol are now read as prices: "lei" (RON), "kr" (SEK, NOK, DKK), "zł", "Kč", "Ft", "лв" and a few more, with a space, no-break space or narrow no-break space before the amount. Before, a `listing` priced in RON came back with no `total`, no `original_total` and breakdown lines without a `price`.

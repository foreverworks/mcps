---
"@foreverworks/mcp-bnr": minor
---

A library entry point, `@foreverworks/mcp-bnr/library`, for a service that converts amounts itself: `makeRatesClient()` reads BNR's rates the way the tools do, with the same caching, and answers `rateOn(currency, date)` (the rate in force on a day, its multiplier and the day BNR published it) and `fixingOn(date)` (every rate of that fixing, from one read). Rates stay BNR's exact text. The server is unchanged.

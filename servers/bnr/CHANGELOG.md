# @foreverworks/mcp-bnr

## 0.2.0

### Minor Changes

- 1a80307: A library entry point, `@foreverworks/mcp-bnr/library`, for a service that converts amounts itself: `makeRatesClient()` reads BNR's rates the way the tools do, with the same caching, and answers `rateOn(currency, date)` (the rate in force on a day, its multiplier and the day BNR published it) and `fixingOn(date)` (every rate of that fixing, from one read). Rates stay BNR's exact text. The server is unchanged.

## 0.1.3

### Patch Changes

- 6f9174c: The server is also hosted for anyone, free and with no sign-in, at `https://mcp.foreverworks.com/bnr`, and the MCP Registry lists that address beside the npm package. Every tool is there, rate-limited for each caller. The README says how to add it to Claude and to other clients.
- Updated dependencies [d672e23]
- Updated dependencies [8f76786]
- Updated dependencies [ca27413]
- Updated dependencies [e68c576]
- Updated dependencies [6f9174c]
- Updated dependencies [579dbca]
  - @foreverworks/mcp-kit@0.4.0

## 0.1.2

### Patch Changes

- c132159: The server's instructions, which your client hands the model at the start of every session, are about half as long, so every session costs less. They now say what the server reaches, the tool to start with, the flows that run across tools, and what the model must know before its first call (what spends money, sends, publishes or acts on something in a home, and what to do when a sign-in is needed). What a tool's own description already says is left to it. Nothing a tool does changes.
  
  porkbun: the vendor's paragraph on publishing a site is now one sentence, and `deploy_site`'s description carries its checks, adding that `list_hosting_files` shows what is already there before an upload replaces it.
- Updated dependencies [75ea94a]
- Updated dependencies [0834240]
- Updated dependencies [64969a3]
- Updated dependencies [4ef1bf8]
- Updated dependencies [7b93f2f]
- Updated dependencies [27f0094]
  - @foreverworks/mcp-kit@0.3.0

## 0.1.1

### Patch Changes

- Updated dependencies [2447a0d]
- Updated dependencies [db52a0b]
  - @foreverworks/mcp-kit@0.2.0

## 0.1.0

The first release. The National Bank of Romania's reference exchange rates: the rate in force on a day with the date BNR published it, amounts converted to and from RON, several currencies or a window of fixings at once, and the annual average ANAF uses for foreign income in the D212. Rates are BNR's exact text, and every conversion is computed in exact decimals. In the first days of January, before BNR publishes the new year's file, today's rate is December's last fixing.

Every tool is `read`, and it needs no account or key. Nothing here moves money: no tool is `money`.

It speaks MCP protocol revisions 2026-07-28 and 2025-11-25, over stdio and loopback HTTP, and lists the same tools to both.

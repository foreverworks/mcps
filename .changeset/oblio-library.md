---
"@foreverworks/mcp-oblio": minor
---

A library entry point, `@foreverworks/mcp-oblio/library`, for an app that keeps the Oblio credentials of several companies: `makeOblio({ clientId, clientSecret })` builds the client the tools use for one account, with its access token held in memory only (no config file, no state directory, no environment, no timers) and its own request throttles. It reads clients, products, series, VAT rates, companies and issued invoices, and takes its own `fetch` and `apiBase` so a test can run against a mock. The client is the whole port, so it also issues invoices and proformas, records payments, and cancels, restores and deletes invoices (the operations the server marks `money`). None of the server's confirmation comes with it: a caller that uses those calls owns the check before each one. The server and its tools are unchanged.

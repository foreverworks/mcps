---
"@foreverworks/mcp-enable-banking": minor
---

The package can be imported as a library (`@foreverworks/mcp-enable-banking/library`): the same Enable Banking adapter the tools use, with the application's key handed in as PEM text and the consent kept by the caller instead of read from `app.json` and `sessions.json`, the redirect chosen per authorization, and the transaction mapper that keeps amounts exact. The server is unchanged.

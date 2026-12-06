---
"@foreverworks/mcp-anaf-efactura": minor
---

The package can be imported as a library (`@foreverworks/mcp-anaf-efactura/library`): the same reads the tools make, with the grant handed in per client instead of read from `app.json` and `tokens.json`, plus `refreshGrant` and the authorization-code helpers for a caller that stores the token pair itself. The server is unchanged.

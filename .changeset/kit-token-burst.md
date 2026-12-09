---
"@foreverworks/mcp-kit": minor
---

The default burst of `MCP_HTTP_RATE` is now 2000 instead of 200; the sustained rate stays 20 a second. Every session sharing one token reconnects within seconds when a server restarts, about six requests each, and 200 refused a few dozen of them with 429s, which a client shows as a failed server until it is reconnected by hand. A public server that relies on the default now lets one address burst further: set `MCP_HTTP_RATE` there if you want it lower.

---
"@foreverworks/mcp-kit": minor
---

Every tool now states its title in `annotations.title` as well as at the top level, unless it wrote its own there: clients that read only one of the two, and connector directories that check for it, now see a name instead of the tool's identifier.

A public server can name the address ranges a platform calls from on behalf of all its users in `MCP_HTTP_SHARED_EGRESS` (Claude's are `160.79.104.0/21` and `153.61.208.0/20`). Every caller in one range then counts under one limit, `MCP_HTTP_SHARED_RATE` (by default 20 a second, a burst of 2000), instead of each address's `MCP_HTTP_RATE`, so a platform's users no longer share one person's allowance. Nothing changes until you set it.

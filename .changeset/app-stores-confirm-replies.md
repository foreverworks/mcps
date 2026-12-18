---
"@foreverworks/mcp-app-stores": minor
---

`reply_app_store_review` and `reply_play_review` are confirmed writes: where the deployment sets `MCP_CONFIRM`, a person sees the store, the review id and the first 120 characters of the reply before it is published. Both stay `write` and idempotent. With the default `MCP_CONFIRM=client` the tools carry the client's confirmation mark.

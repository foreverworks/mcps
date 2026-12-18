---
"@foreverworks/mcp-app-stores": minor
---

`reply_app_store_review` and `reply_play_review` are confirmed writes: where the deployment sets `MCP_CONFIRM`, a person sees the store, the review id, the Play package, whether the reply replaces an existing one and as much of the reply text as the 300-character line holds before it is published. Both stay `write` and idempotent. With the default `MCP_CONFIRM=client` the tools carry the client's confirmation mark.

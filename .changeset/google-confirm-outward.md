---
"@foreverworks/mcp-google": minor
---

`send_message`, `send_draft`, `share_file` and `update_permission` are confirmed writes, and `reply` and `forward` are confirmed when `send` is true (a draft they save stays free). Where the deployment sets `MCP_CONFIRM`, a person confirms each one: the server asks with a line naming the account, the recipients and subject, or the file, the grantee and the role, and a client that calls the endpoint directly cannot skip the question. With the default `MCP_CONFIRM=client` these tools now carry the client's confirmation mark, so Claude Code prompts before each call, a draft `reply` or `forward` included. The tools' access class stays `write`.

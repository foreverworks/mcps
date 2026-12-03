---
"@foreverworks/mcp-porkbun": minor
---

New setting `PORKBUN_CONFIRM_WRITES` (`true`, `1` or `on`; off by default, so nothing changes unless you set it). When on, every `write` tool (DNS records, nameservers, glue and DNSSEC records, URL and email forwards, hosting files, webhooks, Cloudflare records, transfer preparation, verification codes) is confirmed like a purchase, in whichever way `MCP_CONFIRM` says, each with a one-line summary that names the action, the domain and the values and never a secret. They stay `write` in the tool tables. `money` tools are always confirmed, whatever this says, and a value the server does not know stops it at start.

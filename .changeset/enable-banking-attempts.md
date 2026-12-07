---
"@foreverworks/mcp-enable-banking": minor
---

The library's client takes an `attempts` option: how many times one request is tried (four by default). A caller that meters the bank's daily reads itself sets 1, so a request that fails is never a second read.

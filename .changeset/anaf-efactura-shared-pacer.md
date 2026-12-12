---
"@foreverworks/mcp-anaf-efactura": patch
---

anaf-efactura's Worker paces the VAT registry at one request a second across every isolate when it binds `MCP_PACER` (its `worker.json` declares it), through the kit's shared pacer. Nothing changes on Node.

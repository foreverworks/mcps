---
"@foreverworks/mcp-rag": patch
---

Embedding requests to Cloudflare Workers AI are now split so each stays under the model's input-token budget, estimated from the text, as well as under the batch size. A batch of long passages no longer fails the whole request, and a single chunk too large for any request is named by its position in the error.

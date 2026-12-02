---
"@foreverworks/mcp-notion": patch
---

The error for something that is not a Notion id or URL now lists every host a URL may be on, `notion.so`, `notion.site` and `notion.com`, taken from the same list the check uses, so the two cannot drift apart.

---
"@foreverworks/mcp-rag": patch
---

A `where` condition on a datetime field now accepts a plain day (`YYYY-MM-DD`) as well as a full instant, in `gte`, `gt`, `lte`, `lt`, `in` and equality, in `search`, `list_sources` and `similar`. A day is read as that day's start in UTC, so `{"modified": {"lt": "2026-12-02"}}` means before that day. Other values are still refused.

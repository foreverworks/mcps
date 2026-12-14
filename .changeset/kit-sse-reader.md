---
"@foreverworks/mcp-kit": minor
---

New `makeSseReader`: a reader of a Server-Sent Events byte stream for a client. Feed it text as it arrives, cut anywhere, and it returns the events completed by that text with their id, event name and data; comment lines and `retry` are skipped. It is the reader `mcp-notes watch` already used, now shared so a second client does not copy it.

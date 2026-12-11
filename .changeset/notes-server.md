---
"@foreverworks/mcp-notes": minor
---

A new server, `notes`: a shared store of markdown notes in Postgres for several assistants. A note is a file kept byte for byte, with a version, a history, `[[links]]` to other notes, and full-text search; notes live in layers, and each client has `none`, `read` or `write` rights per layer, set in a JSON config file. `get`, `list`, `search`, `history` and `export` are `read`. `put`, `rename`, `archive` and `import` are `write`: they change only the server's own database, and none is `money`. `put`, `rename` and `archive` take the version the client read and refuse a note that changed meanwhile (`stale`, with the current note), so two assistants cannot overwrite each other. `export` and `import` mirror a layer with a folder: importing what was exported changes nothing.

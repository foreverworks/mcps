---
"@foreverworks/mcp-notes": minor
---

`notes` can keep the lines of index notes as a table. A layer's new `indexes` setting (a list of path patterns, empty by default) names the notes that list other notes; every `put`, `import`, `rename` and `archive` of one parses its list items in the same transaction into section, position, title, target, hook and the line as written, and the new `read` tool `index` returns them, or with `target` every line that points at one note. The note's text stays the source of truth, and an index that is archived loses its entries. The `index_entries` table of the first version, which was never written, gets its new columns in place when the server starts, and at startup the server fills the table from the notes already stored, in the background and as itself, leaving alone a note whose entries already match. `index` never writes, and pages with `after` and the `next` cursor it returns.

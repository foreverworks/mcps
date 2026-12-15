---
"@foreverworks/mcp-bitwarden": minor
---

`replace_note_field` puts a new value in one field of a secure note that already exists, so a rotated secret stays in the note people know instead of adding another with nearly the same name. The value is typed or read from a file, by `create_note`'s rules; the note's id, name, collection, notes and other fields stay as they are. The answer gives the stored value's length and SHA-256, read back after a sync, never the value. The value a hidden field held before stays in the item's history, and `get_field` with the new `previous: true` reads it. A failure that leaves the result uncertain is answered as `outcome_unknown`: read the note before trying again.

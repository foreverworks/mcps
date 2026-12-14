---
"@foreverworks/mcp-rag": major
---

Every collection now holds one kind of source, from a closed list: `file`, `notes`, `github-issue`, `legislatie`, `onrc` and `url`. `create_collection` requires `source_kind`, and a collection keeps its kind. The kind decides each document's reference (`file:/srv/docs/a.md`, `notes:shared/memory/a.md`, `github-issue:example/project#12`, `legislatie:12345/art-2`, `onrc:srl/infiintare`, `url:https://example.org/a`), its version and its metadata fields, and every write is checked against it: an unknown metadata key, a value of the wrong type or a reference of another kind is refused with the reason. `list_collections` shows each collection's kind with its fields.

What changes for you:

- A `file` collection stores each file under `file:<path>`, so `source` in every reply starts with `file:`. A path still works for `index_path`, `remove_source`, `read_document`, `similar` and `source_prefix`.
- `index_path` into a collection of any other kind reads markdown files whose YAML frontmatter describes the document in a `rag` block (`ref`, `version`, `meta`, and `valid_from` and `valid_to` for `legislatie`); only the body below it is indexed.
- `import_chunks` lines are described the same way, with `ref`, `version`, `meta`, `valid_from` and `valid_to`; `source` may be left out and, when given, must be the document's key. Importing into a `file` collection is refused.
- `search` and `list_sources` take `where`, conditions on the metadata (equality, `in`, ranges, `contains` for lists), and `as_of`, the day whose `legislatie` versions are read (a search reads today's by default). `search` takes `prefer_recent`, which moves newer documents up a little after the reranker. Without these arguments a search runs the query it did before.
- Search results, `expand`, `similar` and `read_document` add `ref`, `source_kind`, `version`, `meta`, `valid_from`, `valid_to` and `original`, where to read the document whole.
- The notes follower stores a note as `notes:<layer>/<path>` with its version, type and name. `source_root` in `RAG_FOLLOW_FILE` is ignored, and `health` names it until it is removed.
- Collections made by an earlier version have no kind: they are searched as before and refuse writes until `RAG_SOURCE_MIGRATION_FILE` names a plan that gives them one at start, in place, keeping their embeddings. `health` shows the plan's state under `source_migration`, and under `sources` each collection's kind, the documents no feeder has confirmed since the migration, and the collections whose feeder has not confirmed them for longer than their kind allows.

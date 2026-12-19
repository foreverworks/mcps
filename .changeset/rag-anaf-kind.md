---
"@foreverworks/mcp-rag": minor
---

A new source kind, `anaf`, for the technical files a tax authority publishes to filers and software (form structures, schemas, code lists, validation rules, guides and web service APIs). A document is `anaf:<collection>/<document>` with the collection one of `formulare`, `saft`, `efactura`, `etransport` and `servicii-web`; its version is the day it was observed, and its metadata carries the collection, the document, the kind of file and the page it was read from. `create_collection` takes `source_kind: "anaf"`.

---
"@foreverworks/mcp-rag": minor
---

The parsers can run in a container of their own. A second entry point, `dist/extractor.js` (`npm run start:extractor`, or `MCP_SERVER=rag-extractor` in the image's `rag` stage), serves `POST /extract` and `GET /tools` over HTTP with a bearer token, no database, no file folders and no other setting than `RAG_EXTRACT_TOKEN_FILE`, `RAG_EXTRACT_PORT`, `RAG_EXTRACT_HOST` and `RAG_MAX_FILE_BYTES`. The server sends each file's bytes there when `RAG_EXTRACT_URL` is set (with `RAG_EXTRACT_TOKEN_FILE`, and `RAG_EXTRACT_TIMEOUT_MS` for a file's deadline, 15 minutes by default) and can then run from the plain image; `health` lists the sidecar's tools, and a sidecar that does not answer is an `extract` error naming `RAG_EXTRACT_URL`. With `RAG_EXTRACT_URL` unset nothing changes.

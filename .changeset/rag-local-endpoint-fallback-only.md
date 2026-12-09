---
"@foreverworks/mcp-rag": minor
---

A local embedding endpoint that only backs Workers AI up is no longer needed while Workers AI answers. Set `RAG_EMBED_IDENTITY` and `RAG_EMBED_DIMENSION` together with `RAG_EMBED_URL` and the server takes the model's identity and vector length from them instead of asking the endpoint, so `health`, `create_collection` and `search` keep working while the endpoint is down or still downloading its weights. The endpoint is checked against those values only when it is used, as the fallback for a question when Workers AI fails or to index a collection recorded as local.

The hourly compatibility probe no longer fails a search when the local endpoint is not usable and the identity and dimension are configured. If the endpoint does not answer within `RAG_QUERY_TIMEOUT_MS`, refuses the connection, serves another model than `RAG_EMBED_IDENTITY` says or makes vectors of another length, the Workers AI answer is used, nothing is spent on a probe, and the probe is tried again on the next question. An endpoint that answers with an error is still a failure. `health` reports an endpoint that does not answer within five seconds, or serves another model, under `local_endpoint` and in `problems`, without marking the model unhealthy (unless `RAG_QUERY_PROVIDER` is `local`, where every question needs it).

Nothing changes until you set both variables. To keep the vectors you have, set `RAG_EMBED_IDENTITY` to the `model` that `health` or `list_collections` shows today (the endpoint's model id and revision, as `model@revision`) and `RAG_EMBED_DIMENSION` to the `dimension` that `health` shows.

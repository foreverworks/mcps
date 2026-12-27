---
"@foreverworks/mcp-kit": minor
---

A public server on Cloudflare Workers can read data built outside the Worker. `@foreverworks/mcp-kit/worker` adds `bucketOf` and `d1Of` for the R2 and D1 bindings a server declares in its worker.json, `parsePointer` and `followPointer` to follow a blue/green pointer object (re-read at most once a minute, loaded only when it changed, the old data kept and marked stale when a load fails), `gunzipInto` to read a gzip object into one array of the size its pointer says, and an optional `bind` on `serveWorker` that hands the Worker's `env` to the server's own data code. The main entry adds `writeDataObject`, which a builder uses to write the gzip object and its pointer. A request that finds no data while another request is loading the first waits for it on its own timer, not on that request's promise (which never settles once its request has ended), and loads the data itself if none came within 10 s.

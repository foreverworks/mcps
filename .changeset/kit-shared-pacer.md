---
"@foreverworks/mcp-kit": minor
---

On Cloudflare Workers, a pacer can hold an upstream to its pace across every isolate: `@foreverworks/mcp-kit/worker` exports `UpstreamPacer`, a Durable Object class a server's Worker module re-exports, and with the namespace bound as `MCP_PACER` every `makePacer` made with a `key` takes its turns from that upstream's object, spaced by its gap, in order, with a bounded queue. The object writes its next slot to its storage only when a slot leaves a caller waiting, so an eviction does not hand out a slot inside the gap of callers still waiting. A gap over five minutes is refused, not shortened. A call whose turn would come after its `maxWaitMs` is refused before it is sent, as a timed-out request. Without the binding each isolate paces its own calls, and says so with its first request. Nothing changes on Node, where `key` and `maxWaitMs` are not read.

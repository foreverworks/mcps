---
"@foreverworks/mcp-onrc": minor
---

A program that serves many accounts can now use the portal client as a library: `@foreverworks/mcp-onrc/library` takes each account's session per call (`makeOnrcClient`), hands a refreshed session back through `onSession`, and runs the browser sign-in as two plain functions (`makeOnrcLogin`: `begin` and `complete`). It reads no environment, keeps no state directory and writes nothing to disk. The server itself is unchanged.

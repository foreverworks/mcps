---
"@foreverworks/mcp-kit": minor
---

A write marked `confirm: true` may add `confirmWhen(args)`, a predicate on the call's arguments: the call needs a person only when it returns true, and runs as a plain write when it returns false. A predicate that throws or rejects asks. `confirmWhenText` completes the sentence in the tool's description. `needsPerson(rule)` still means the tool may need a person; the new `needsPersonFor(rule, args)` answers for one call. A money rule cannot carry `confirmWhen`.

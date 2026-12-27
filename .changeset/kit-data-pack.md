---
"@foreverworks/mcp-kit": minor
---

A Worker can read a large data object a part at a time. `writeDataPack` writes the parts as gzip members of one object, with a catalog at its end; `openDataPack` reads the catalog alone and `read(name)` one part, by a range read (`DataBucket.get` takes R2's `range`). A read from an object that was replaced since its catalog was read fails with `PackReplacedError` instead of returning other bytes, also when the new object is shorter and the bucket refuses the range or ends it early, as R2 does, and `Follower.renew()` reads the pointer again at once. `writeDataObject` and existing servers are unchanged.

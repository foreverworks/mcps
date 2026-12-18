---
"@foreverworks/mcp-bitwarden": minor
---

`delete_item` moves a login or secure note to Bitwarden's trash, for a secret that must stop being handed out, such as a revoked token or a key that moved elsewhere. It is `write`, marked destructive, and goes no further than the trash: Bitwarden keeps the item for 30 days, when you can restore it from the web vault's Trash. It acts only on items in the account's organization collections, refuses one in the account's own vault, and is safe to repeat: an item already in the trash is answered as it is.

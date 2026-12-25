---
"@foreverworks/mcp-anaf-spv": patch
---

`submit_contact_form` with `dry_run: false` answers what SPV registered the message under again. On the new portal the page after the send carries no named registration number, only the form's own id (`idFormular`, beside `inrolare` and `linkuri`), so a message SPV took came back as a `drift` that said it may have been sent. The server now answers that id as `registration_number`, with the day it was sent; the old named numbers are still read first.

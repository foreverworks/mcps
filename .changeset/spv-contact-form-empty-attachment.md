---
"@foreverworks/mcp-anaf-spv": patch
---

`submit_contact_form` without an attachment works again. Node's FormData writes a file part with an empty name without `filename=""`, so the empty `docum` input reached SPV as a text field and SPV answered 500 to every message sent without a file. The form now goes out as a multipart body written the way a browser writes it, the empty file input included.

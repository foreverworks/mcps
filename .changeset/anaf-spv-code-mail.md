---
"@foreverworks/mcp-anaf-spv": patch
---

The sign-in code is read from the new portal's mail. Its subject is now "Cod de siguranță" and the digits stand on their own line under "Introduceți codul de mai jos pentru a continua."; the server reads that form and the old "Cod de siguranta: NNNNNN". The default `ANAF_SPV_MAIL_QUERY` now names only the sender and `newer_than:1d`, because Gmail does not match the new subject when it is typed without diacritics. A query set by hand that names the old subject finds nothing: drop the subject from it.

---
"@foreverworks/oauth-testbed": patch
---

Signing in works from a browser: the issuer's page no longer sends `form-action 'self'`, which Chrome also applies to the redirect back to the client, so the sign-in stopped without an error.

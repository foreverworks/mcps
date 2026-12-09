---
"@foreverworks/oauth-testbed": minor
---

A testbed for OAuth sign-in to an MCP server: `oauth-testbed issuer` is a throwaway authorization server with one user (dynamic client registration, S256 PKCE, resource indicators with JWT access tokens for the resource, refresh tokens, discovery at both RFC 8414 and OpenID addresses), and `oauth-testbed whoami` is an mcp-kit server with one tool that says who the token belongs to. Put both behind HTTPS, add the whoami server as a Claude custom connector, sign in and call the tool. In the container image, `MCP_SERVER=oauth-testbed` with `OAUTH_TESTBED_COMMAND=issuer` or `whoami`.

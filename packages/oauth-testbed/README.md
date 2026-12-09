# OAuth testbed

You set up OAuth sign-in for an MCP server and want to know it works before a
real user finds out it does not. This package gives you the two ends to try it
with:

- **`issuer`**, a throwaway OAuth authorization server with one user. It does
  what Claude's custom connectors and other MCP clients expect: discovery at
  both `/.well-known/oauth-authorization-server` and
  `/.well-known/openid-configuration`, dynamic client registration, S256 PKCE,
  resource indicators (RFC 8707) with JWT access tokens whose audience is the
  resource, refresh tokens, and the `iss` in its answers (RFC 9207). It runs on
  [oidc-provider](https://github.com/panva/node-oidc-provider).
- **`whoami`**, an MCP server on [mcp-kit](../mcp-kit/README.md) with one tool
  that answers with the identity the token carried: subject, issuer, client,
  scopes and expiry. If it answers with your test user, the client, the
  authorization server and the MCP server agree.

The issuer keeps everything in memory and makes its signing keys at start: a
restart forgets every client and token, and clients register again. That is
what a test server should do, and the reason it must never sign in real users.

## Run it

From a clone of this repository, after `npm ci && npm run build`, or from its
container image (below). Both need HTTPS on the public side, so put them behind the proxy or tunnel you
already use, each on its own host name (the examples use `auth.example.com`
and `mcp.example.com`).

1. Pick a password for the test user and hash it. Only the hash goes in the
   configuration:

   ```sh
   printf '%s\n' "$PASSWORD" | node packages/oauth-testbed/dist/index.js hash-password
   ```

2. Start the issuer:

   ```sh
   OAUTH_TESTBED_COMMAND=issuer \
   OAUTH_TESTBED_ISSUER=https://auth.example.com \
   OAUTH_TESTBED_RESOURCES=https://mcp.example.com/mcp \
   OAUTH_TESTBED_PASSWORD_SCRYPT='scrypt:32768:8:1:...' \
   OAUTH_TESTBED_REDIRECT_URIS=https://claude.ai/api/mcp/auth_callback \
   OAUTH_TESTBED_HOST=0.0.0.0 OAUTH_TESTBED_PORT=8080 \
   node packages/oauth-testbed/dist/index.js
   ```

3. Start the whoami server in OAuth mode:

   ```sh
   OAUTH_TESTBED_COMMAND=whoami \
   MCP_HTTP_PORT=8081 MCP_HTTP_HOST=0.0.0.0 \
   MCP_HTTP_OAUTH_ISSUER=https://auth.example.com \
   MCP_HTTP_OAUTH_RESOURCE=https://mcp.example.com/mcp \
   node packages/oauth-testbed/dist/index.js
   ```

4. In Claude, add a custom connector with the URL
   `https://mcp.example.com/mcp`, connect, sign in as `tester` with your
   password, and ask it to call `whoami`.

In the repository's container image, the same is `MCP_SERVER=oauth-testbed`
with `OAUTH_TESTBED_COMMAND` set to `issuer` or `whoami`.

## Settings

Every variable, with its default:
[docs/configuration.md](../../docs/configuration.md#trying-it-with-the-oauth-testbed).
The whoami server takes mcp-kit's `MCP_HTTP_*` variables, described just above
that table.

## What it decides for you

- **Consent comes with signing in.** There is one page: the user name and
  password, with the client's name and the resource it asks for.
- **A request with no scope gets `mcp`.** MCP clients ask for no scope when the
  server names none, and every token carries the `mcp` scope for its resource.
  Give the whoami server `MCP_HTTP_OAUTH_SCOPES=mcp` to check that scopes pass
  through.
- **A failed sign-in waits a second** before it answers, and the password is
  checked against an scrypt hash, so guessing it over the network is slow.

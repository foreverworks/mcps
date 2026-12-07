# @foreverworks/mcp-enable-banking

## 0.3.0

### Minor Changes

- eaf94b3: The library's client takes an `attempts` option: how many times one request is tried (four by default). A caller that meters the bank's daily reads itself sets 1, so a request that fails is never a second read.

## 0.2.0

### Minor Changes

- 03469b9: The package can be imported as a library (`@foreverworks/mcp-enable-banking/library`): the same Enable Banking adapter the tools use, with the application's key handed in as PEM text and the consent kept by the caller instead of read from `app.json` and `sessions.json`, the redirect chosen per authorization, and the transaction mapper that keeps amounts exact. The server is unchanged.

## 0.1.3

### Patch Changes

- Updated dependencies [d672e23]
- Updated dependencies [8f76786]
- Updated dependencies [ca27413]
- Updated dependencies [e68c576]
- Updated dependencies [6f9174c]
- Updated dependencies [579dbca]
  - @foreverworks/mcp-kit@0.4.0

## 0.1.2

### Patch Changes

- c132159: The server's instructions, which your client hands the model at the start of every session, are about half as long, so every session costs less. They now say what the server reaches, the tool to start with, the flows that run across tools, and what the model must know before its first call (what spends money, sends, publishes or acts on something in a home, and what to do when a sign-in is needed). What a tool's own description already says is left to it. Nothing a tool does changes.
  
  porkbun: the vendor's paragraph on publishing a site is now one sentence, and `deploy_site`'s description carries its checks, adding that `list_hosting_files` shows what is already there before an upload replaces it.
- Updated dependencies [75ea94a]
- Updated dependencies [0834240]
- Updated dependencies [64969a3]
- Updated dependencies [4ef1bf8]
- Updated dependencies [7b93f2f]
- Updated dependencies [27f0094]
  - @foreverworks/mcp-kit@0.3.0

## 0.1.1

### Patch Changes

- Updated dependencies [2447a0d]
- Updated dependencies [db52a0b]
  - @foreverworks/mcp-kit@0.2.0

## 0.1.0

The first release. Your bank accounts through Enable Banking, a licensed PSD2 provider: statements searched across accounts by text, direction and amount, exported as CSV, balances, and the consents themselves with the date each one ends. Amounts stay exact decimal strings from the bank to the answer.

Nothing here moves money out of an account. Its one `money` tool is `start_auth`, because a new consent is a legal agreement with your bank; a client that honours the confirmation mark asks you before every call. Its `write` tools finish a consent (`complete_auth`) and end one (`revoke_session`).

It speaks MCP protocol revisions 2026-07-28 and 2025-11-25, over stdio and loopback HTTP, and lists the same tools to both.

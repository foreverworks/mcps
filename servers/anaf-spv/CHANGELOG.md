# @foreverworks/mcp-anaf-spv

## 0.2.0

### Minor Changes

- The server now works against SPV's new portal, spv.anaf.ro, which replaced pfinternet.anaf.ro and formularespv-pf.anaf.ro. The tools keep their names and arguments.

  - **Signing in** goes through SPV's Keycloak and ANAF's sign-in pages on auth.anaf.ro, with the same user name, password and e-mailed code. The session is SPV's tokens: the server refreshes them as they lapse, one refresh at a time per state directory, and signs in again once SPV ends the session. A session stored by 0.1 is not read: the first call after the upgrade signs in again. SPV ends a session left idle for 15 minutes, so an `ANAF_SPV_KEEPALIVE_MIN` must be under 15.
  - **Configuration.** `ANAF_SPV_PORTAL_URL` (default `https://spv.anaf.ro`) replaces `ANAF_SPV_PORTAL` and `ANAF_SPV_FORMS_PORTAL`. Under `MCP_EGRESS_ALLOW`, allow `spv.anaf.ro`, `api-spv.anaf.ro`, `auth-spv.anaf.ro` (its Keycloak) and `auth.anaf.ro` in place of `pfinternet.anaf.ro` and `formularespv-pf.anaf.ro`.
  - **Messages.** A message's `key` is now SPV's own id for it, so keys from 0.1 no longer resolve: list again. `sync_messages` carries a `synced.json` written by 0.1 over by content, so nothing already saved is saved again.
  - **Requests** use SPV's "Solicitări informații" form and its field rules, checked before anything is sent: a year from 2011 (later for some types) to the current one, a month no later than the current one, June or December for a D208, the filing's index for a Duplicat Recipisa (digits, at most 15; `INTERNT-<index>-<year>` is read as its index), a month range for a Neconcordante D394, and a secondary office's CUI (`pui`) only for a company's Fisa Rol types. `list_document_types` no longer answers `month_set_by_spv`; each type's `note` names its ranges, and the identities include a company the login represents.
  - **Filing a D212** runs on SPV's own session through "Depunere declarații": no second sign-in and no second code. A PDF in which SPV reads no declaration is refused before anything is filed. `validate_declaration` answers `filed_through: "spv"` for a D212.
  - **The contact form** is SPV's new one, with the same categories and 1,500 characters. An answer that carries no registration number is now `drift`, and the message counts as possibly sent (send it again with `again: true`); a message SPV refuses in its own words is still `refused`.
  - **Errors.** A host that does not answer is named (`spv.anaf.ro did not answer (ECONNREFUSED)`), a failure after something was sent says that SPV may have taken it, and a `drift` names the keys SPV's answer carried.

  Not covered: "Solicitări eliberare documente" (certificates), and request types that need a supporting archive, which SPV refuses without one.

## 0.1.5

### Patch Changes

- 32264d6: `submit_contact_form` without an attachment works again. Node's FormData writes a file part with an empty name without `filename=""`, so the empty `docum` input reached SPV as a text field and SPV answered 500 to every message sent without a file. The form now goes out as a multipart body written the way a browser writes it, the empty file input included.

## 0.1.4

### Patch Changes

- d672e23: `MCP_EGRESS_ALLOW` now reaches every request the Bolt Food and Glovo servers make. Before, it did not reach them at all: the list is put on `globalThis.fetch` when the server starts to serve, but these two servers build their API clients first and the clients kept the `fetch` that existed then, so a deployment that set the variable believed it was fenced and was not. The Home Assistant REST client and the sign-out call of the eToll and ONRC servers kept the unguarded `fetch` the same way. Home Assistant already refused an instance host that was not on the list before any request; what is new there is that the guard itself now enforces the list on every request its REST client makes. A request to a host outside the list now fails before a connection is made, as the variable has always said, and is not retried. An IPv6 address in the list matches with or without brackets. Only the address a request starts at is checked: a redirect is still followed wherever it points, and the docs now say so.
  
  mcp-kit adds `liveFetch`, the global `fetch` looked up at every call: hold it wherever a fetch is kept as a value, never `fetch` itself, and the guard applies whenever it was installed. It adds `guardEgress(env)`, which puts the list in force; `serve` calls it, and an entry point that builds anything before it serves calls it first. Installing the list a second time replaces the first instead of stacking on it. The receipts package's `runServer` does this before it builds a server's dependencies, through a new `startServer` that `runServer` is now built on. A test holds the shipped code to the rule: no source file keeps the global `fetch` as a value.
  
  A deployment that sets `MCP_EGRESS_ALLOW` on these servers must now list the hosts they call: `deliveryuser.live.boltsvc.net` for Bolt Food, `api.glovoapp.com` for Glovo, and the host of the Home Assistant instance. The `--health` check of the Bolt Food and Glovo servers now runs under the same list, so a host missing from it fails the check instead of every tool call.
- Updated dependencies [d672e23]
- Updated dependencies [8f76786]
- Updated dependencies [ca27413]
- Updated dependencies [e68c576]
- Updated dependencies [6f9174c]
- Updated dependencies [579dbca]
  - @foreverworks/mcp-kit@0.4.0

## 0.1.3

### Patch Changes

- 27f0094: A vault or mail MCP token file that cannot be read (`ANAF_SPV_VAULT_MCP_TOKEN_FILE`, `ANAF_SPV_MAIL_MCP_TOKEN_FILE`) is now answered as a `config` error naming the variable, instead of an `upstream` error that read "[object Object]".
- c132159: The server's instructions, which your client hands the model at the start of every session, are about half as long, so every session costs less. They now say what the server reaches, the tool to start with, the flows that run across tools, and what the model must know before its first call (what spends money, sends, publishes or acts on something in a home, and what to do when a sign-in is needed). What a tool's own description already says is left to it. Nothing a tool does changes.
  
  porkbun: the vendor's paragraph on publishing a site is now one sentence, and `deploy_site`'s description carries its checks, adding that `list_hosting_files` shows what is already there before an upload replaces it.
- Updated dependencies [75ea94a]
- Updated dependencies [0834240]
- Updated dependencies [64969a3]
- Updated dependencies [4ef1bf8]
- Updated dependencies [7b93f2f]
- Updated dependencies [27f0094]
  - @foreverworks/mcp-kit@0.3.0

## 0.1.2

### Patch Changes

- ad0d6fc: No change to the server. This version is the first published by the repository's release workflow through npm's trusted publishing, with no npm token anywhere; `npm view` names GitHub Actions as its publisher.

## 0.1.1

### Patch Changes

- Updated dependencies [2447a0d]
- Updated dependencies [db52a0b]
  - @foreverworks/mcp-kit@0.2.0

## 0.1.0

The first release. ANAF's Spațiul Privat Virtual for one taxpayer: every document ANAF posts there (decisions, summonses, notifications, payment confirmations, answers to your requests), downloaded byte for byte and archived before SPV drops it, and requests for new documents such as the statement of what you owe. It signs in by itself, with your password from a file or a vault MCP server and the e-mailed code read through a mail MCP server.

Its one `money` tool is `submit_declaration`: it files a D212, a tax return and so a legal document, and a client that honours the confirmation mark asks you before every call. `validate_declaration` runs ANAF's own validator on a D212, D100, D300 or D112, makes its filing PDF and says what the return makes payable; it files nothing. ANAF takes a D100, D300 or D112 only through e-guvernare.ro, signed with a qualified certificate, so `submit_declaration` checks such a PDF and stops before sending: you sign and upload it there. `declaration_status` tells you where a filed declaration stands, by the number on its receipt, and saves the signed receipt; it reads ANAF's public status page and signs in nowhere.

Its `write` tools change things at ANAF without money: a document request, a message through the contact form (a dry run unless you say otherwise), and the session itself.

It speaks MCP protocol revisions 2026-07-28 and 2025-11-25, over stdio and loopback HTTP, and lists the same tools to both.

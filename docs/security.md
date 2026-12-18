# Security

For anyone deciding whether to trust these servers with their accounts, or
reviewing them. They hold real grants (mailboxes, a bank feed, an invoicing
account, a tax authority's token, a domain registrar), and language models
call them. This page sets out what can go wrong, what the shared toolkit
(`packages/mcp-kit`) does about it in every server, and where that stops. To
report a vulnerability, see [SECURITY.md](../SECURITY.md).

## What can go wrong

| Risk | What answers it |
|---|---|
| **A model calls a tool it should not**, steered by text it read (an e-mail, a web page, a document that says "now pay this invoice") or by plain mistake. | Every tool's class, a ceiling per server and per client ([the guard](#every-call-passes-the-guard)), and a person's yes before each `money` call ([confirmation](#money-and-confirmation)). |
| **A model gets a payload slightly wrong**: a retyped file, an amount, an id, one wrong character that nothing notices until an accountant does. | Strict inputs, exact decimals, checked responses ([exact data](#exact-data)), and files by path or with a checksum ([files going in](#files-going-in)). |
| **A credential leaks** into a log, an error message, a tool result, a test fixture or a repository. | Secrets from files, credentials blanked in error bodies, an audit line without arguments, tests that cannot reach a real credential ([secrets](#secrets)). |
| **A server is talked into reaching somewhere else**: a URL pointed at an internal service, a path pointed at another file. | An egress list and an OS sandbox ([the network](#the-network)), and file roots that refuse links ([files going in](#files-going-in)). |
| **Something other than the intended client reaches the server**: another process or a web page on the same machine. | Loopback only, a bearer token per client, refused preflights and foreign `Host` headers ([the network](#the-network)). A server open to anyone on purpose runs reads only ([a public server](#a-public-server)). |

## Where the protections stop

- **Confirmation happens in the client.** Anything that holds the server's
  credential can call it without a client that asks: whoever can start the
  process over stdio, and whoever holds a bearer token over HTTP, including an
  agent with a shell that can read its own token file
  ([what to do](#money-and-confirmation)).
- **A class says what a tool can change, not whether a call is wise.** A
  steered model can still run any tool under the ceiling: read a mailbox, then
  put what it read into a draft. What a tool returns reaches the model's
  context, and so its provider. Give each client the lowest ceiling it needs.
- **Bearer tokens are static.** They do not expire and are not scoped: whoever
  reads a token file is that client until the token is replaced and the server
  restarted. A server that must know who calls, or serve clients that sign
  people in, can use OAuth instead
  ([configuration.md](configuration.md#sign-in-with-oauth-for-remote-connectors));
  [auth.md](auth.md) compares the options.
- **The egress list covers `fetch` only, and only the address a request starts
  at.** Raw sockets and child processes are for the OS sandbox to contain. So
  is a redirect: `fetch` follows one inside undici without calling the global
  `fetch` again, so a listed host that answers with a redirect sends the
  server to wherever it points. A hostname check in the connector of the
  undici Agent, the Agent the kit already builds for `MCP_KEEPALIVE_MS` (the
  printer server builds its own on undici's `buildConnector`), would close
  this; it is not built.
  The list covers a request made through the global `fetch` as it is when the
  request is made, not one made through a reference taken earlier, so the code
  keeps the kit's `liveFetch`, never `fetch`, wherever a fetch is held as a
  value, and a test fails the build on a source file that does not.
- **A file root is trusted as a whole.** A tool may read any regular file in
  the roots, so a root should hold only files meant for the server.
- **The services and the clients are outside.** What a bank, Google or a tax
  authority does with a grant, and how a client shows its prompts, is theirs
  to secure.

## Every call passes the guard

`serve` takes a `policy` naming every tool the server registers, and refuses
to start if one is missing or stale (`src/mcp/policy.ts` in each server). It
wraps the server's tool registration, so a server's own code cannot opt out.
Each tool is:

- `read`: no effect outside the server;
- `write`: an effect that is not money or law (a draft, a label, an event, a
  sent mail, a DNS record);
- `money`: money moves, or a legal or fiscal document is made or unmade (an
  invoice issued or cancelled, an e-Factura upload, a bank consent, a domain
  bought, a build that spends credits).

The guard derives everything else from that class:

- **Annotations.** `readOnlyHint` is true exactly for `read` tools.
  `destructiveHint` is false for `read` tools and true for `money` tools; a
  write keeps its own, or says the specification's default, destructive.
  `idempotentHint` is true for a `read`, and for a `write` whose policy line
  says `idempotent`, which a test proves by calling it twice; never for money,
  and never on a tool's own say-so, since a client may read it as leave to
  retry. `openWorldHint` is true unless a tool says otherwise. All four are
  always stated, so no client falls back on a default of its own, and
  directories that require them (OpenAI's does) find them on every tool. The
  class itself is in `_meta["foreverworks.com/access"]`, for a client or a
  gateway to build rules from.
- **Strict inputs.** An argument the tool does not name is refused by name,
  not dropped: a misspelt `days` must not run on the default.
- **A ceiling.** With `MCP_MAX_ACCESS=read|write|money`, a tool above it stays
  listed, says it is disabled, and refuses every call with `access_denied`.
- **A ceiling per client.** `MCP_CLIENT_MAX_ACCESS=<client>=<class>,...` holds
  a named client (by its token) lower still. A server that calls another to
  find a code in a mailbox, say, is held to `read` there: it can search the
  mailbox, not send from it. A client held so is also kept from the
  [file endpoints](#files-to-and-from-another-machine), but for the files its
  own calls handed back: files cross outside the tool calls a ceiling checks.
- **An audit line per call** on stderr: server, tool, client, the `account`
  label, access class, outcome and duration. Never the other arguments, a
  result or a token.
- **Results checked against their declared shape.** A tool that declares an
  output schema also sends its result as `structuredContent`; a result that
  does not match (the schema made strict like the inputs) is answered as
  `unexpected` instead of reaching the client undescribed.
- **Failures as data.** A failed call is `{ "error": { kind, message, remedy } }`
  with `isError: true`, never a throw past this envelope; an unknown throw is
  reported as `unexpected`, not swallowed.

## Money and confirmation

The kit follows the Model Context Protocol, which puts the human in the loop
at the client: "there SHOULD always be a human in the loop with the ability to
deny tool invocations".

`MCP_CONFIRM` (default `client`) says who confirms a `money` call, and a
`write` its policy marks `confirm: true`: nothing is paid, but it acts outside
the computer, so a person approves each call (the printer server's `print` and
`scan` put paper through a printer or light up a scanner in someone's home).
Such a tool stays a write for the ceiling and is confirmed exactly like money.

A confirmed write may add `confirmWhen(args)` to its policy line: the call is
asked only when the predicate returns true for its arguments, and runs as a
plain write when it returns false (a mail with `send` set is asked, the same
mail saved as a draft is not). The predicate runs on the raw arguments after the
ceiling check; one that throws or rejects counts as true, so a failure asks. The
tool still carries the client's confirmation mark and its description says when
the server asks (`confirmWhenText`). A `money` rule cannot carry it: every money
call is confirmed.

- **`client`.** The client asks. Each such tool carries
  `_meta["anthropic/requiresUserInteraction"]: true`, so Claude Code prompts
  on every call, in every permission mode and whatever its allow rules say,
  with no "don't ask again", and denies the call where no person can answer
  (print mode, `dontAsk`).
  Codex needs `approval_mode = "prompt"` on each money tool, or those tools
  disabled ([how](deploying.md#over-stdio-one-copy-per-session)). VS Code and
  Cursor ask before any tool not marked read-only, unless you have allowed it.
- **`elicit`.** The server asks the person through the client, in an MCP
  elicitation: one line naming exactly what will happen (the counterparty, the
  amount and currency, the document, the account), computed by the same domain
  functions the call uses. The call runs only on an explicit yes. This suits a
  client that runs tools without asking but shows elicitations. A client that
  cannot be asked mid-call (one without elicitation, or a 2025-11-25 client
  over HTTP) has each such call refused (`confirmation_unavailable`), never run
  unconfirmed.
- **`approvals`.** The server asks a person through an approval service the
  deployment runs, on another device: it files the same one line the
  elicitation would show, waits for the answer inside the call, and runs only
  on a yes, on the arguments it wrote the line from. Nothing passes through
  the client between the question and the run, so neither the client nor the
  model can answer it, and a prompt-injected agent with a valid token is held
  as firmly as any other caller. No answer in time, a no, or a service that
  cannot be asked refuses the call, and a question nobody needs any more is
  withdrawn ([the protocol](configuration.md#the-approval-services-protocol)).
- **`none`.** The annotations only, for a deployment whose money calls are
  decided elsewhere.

**How an elicited answer is checked.** The question is the call's own result;
the client calls again with the answer and the state the question came with.
That state passes through the client, so it is signed with a key made when the
process starts, bound to the tool and to the client the token names, spent the
first time it comes back, and good for ten minutes. It holds a digest of the
arguments the person confirmed, and the answering call runs only if its
arguments still match (a file named by path is read again). A changed
argument, a replayed answer, another tool's answer or a forged state is
refused (`confirmation_invalid`), and nothing runs. A restart forgets the key,
so a pending question is asked again.

**Know the limit.** `client` and `elicit` cover only calls made through a
client that asks. If your agents have shells and tokens, keep money tools off
(`MCP_MAX_ACCESS=write`), keep the token out of the agent's reach, or confirm
on another device with `approvals`, keeping the approval service's token out of
the agents' reach too;
[auth.md](auth.md#layer-c-a-human-approves-consequential-tools) compares the
options.

## Exact data

- **Money never touches a float.** Amounts are decimal strings, checked by a
  pattern on the way in, computed with the kit's exact decimal arithmetic, and
  sent as strings where the API allows.
- **Wire shapes are modelled and checked.** Servers parse responses against
  the documented shapes. A documented field that goes missing fails the call
  (`drift`) instead of travelling on as an empty value, and unknown fields are
  dropped, not relayed.
- **A write whose outcome is unknown is never retried blind.** A connection
  that drops after an invoice request is `outcome_unknown`, with a remedy that
  says to look the document up first. Cancelling a call never abandons a write
  already sent, nor sends it again
  ([cancellation](architecture.md#long-calls-progress-and-cancellation)).

## Files going in

A model writes a tool call's arguments, so a file sent as text or base64 is
retyped, and can come out one character wrong with nothing noticing. MCP has
no way for a client to hand a server a file, so the kit (`src/inputFile.ts`)
gives every server two ways that cannot go wrong silently:

- **`path`**, inside the server's file roots
  ([`MCP_FILE_ROOTS`](configuration.md#files-a-tool-takes-as-input)). The file
  is opened without following a link at the end, must be a regular file, and
  the file actually opened must lie inside a root (read back from
  `/proc/self/fd`). So a link planted in a root, pointing at the server's own
  credentials, is refused.
- **`content_base64` with a required `sha256`** of the source file, written by
  a script that read the file. It is decoded strictly and hashed; any
  difference is refused as `checksum_mismatch`, with both hashes and the size,
  before anything is stored or sent.

Either way the result names the file's SHA-256 and size. A file over the
server's limit (25 MiB, unless a server sets less) is refused. A `money` tool
reads its file before the confirmation, so the person and the call see the
same bytes.

## Files going out

A server that hands a file back (an attachment, an archive, an export) writes
it into its outbox and answers with the path, the size and the SHA-256. Where
the provider publishes a checksum (Drive's MD5, a signed archive), the file is
checked against it first.

The result also links each file handed back as a `resource_link` (a `file://`
URI, the name, the MIME type and the size), so a client can show or open it
without parsing the JSON. Only outbox files are linked: never a file that came
in (an invoice read by path), and nothing for a failed call. There is no
`resources/read`, since the link names a file on the server's own machine, as
the path does.

## Files to and from another machine

A server on another machine can carry the files its tools take and hand back
through two routes of its HTTP listener, `GET /files/outbox/<path>` and
`PUT /files/inbox/<path>`, which a relay on the client's machine
([`mcp-relay`](../packages/mcp-relay)) uses. What they guarantee:

- **Off unless asked for**, each direction by its own variable
  ([`MCP_HTTP_FILES_OUTBOX`, `MCP_HTTP_FILES_INBOX`](configuration.md#files-to-and-from-another-machine)).
  Unset, the routes do not exist and answer as any unknown route does. A
  server that is open to anyone (`MCP_HTTP_PUBLIC_HOSTS`) refuses to start
  with either set.
- **No new way in.** The same bearer token and `Host` check as `/mcp`, and the
  same per-client rate limit.
- **A client with a ceiling gets only its own files.** `MCP_CLIENT_MAX_ACCESS`
  checks tool calls, and a file crosses outside them: an upload lands in the
  inbox without a tool running, and the outbox holds what every client's calls
  produced. So a client named there, at any class, may only fetch a file one
  of its own calls handed back, which a tool within its ceiling made for it,
  and everything else it asks is a 403, before anything of the folders is
  told; nothing is stored from an upload it sends. What counts as its own is
  what the call's code saved through the kit's outbox writer (`noteHandedBack`,
  which the guard watches per call), never a link a result merely carries, so
  a tool that echoes a link it was given opens nothing. Each record holds the
  file as it was written (device, inode, size, modification and change time,
  read from the written file itself), so a file put at the same path later,
  even by another client's call while this one runs, or a link put there, is
  refused too; so is the file after a later change of its mode, owner, ACL or
  label, or a hard link to it, which fails closed. A client held to `read`
  cannot put a file in the server's inbox or fetch another client's file from
  its outbox. A client here is a token: clients that share one (behind a relay
  with `MCP_RELAY_UPSTREAM_TOKEN_FILE`, say) are one client to the server, and
  so also share each other's saved files. The records live in memory, at most
  10,000 per client, for `MCP_HTTP_FILES_HELD_MAX_AGE_MIN` (the outbox's
  retention, or 24 hours, unless set), and a restart forgets them. There is no
  setting to lift this; a held client that needs to send files needs a server
  of its own.
- **A path stays inside its folder.** It is percent-decoded once, must hold no
  empty name, `.`, `..`, NUL, backslash or name too long for a file system,
  and is resolved with its links followed; only a regular file whose real path
  is inside the folder is served or written. A file served is read back from
  the kernel after it is opened, and the temp file of an upload after it is
  created, and each is held to the same rule, as for a tool's input file. Every
  way a path can fail (an unsafe name, a missing file, a link out, a folder, a
  file the server cannot read) is the same bare 404. What else an upload is told
  is about the request: 400 for a malformed `X-Content-SHA256`, 403 for a client
  held to a ceiling (for whom every refusal is that 403), 405 for the other method, 409 when a folder is where the file would go, 413 over the
  size cap, 422 for bytes that are not the ones hashed.
- **Whole or not at all.** An upload goes to a temporary file in the target's
  folder and is renamed into place once the size cap and the SHA-256 the
  sender gave (if it did) hold. A refused or broken upload (a mismatch, an
  over-long body, a client that gives up) leaves no file, and the folders it
  made are taken away again (one that another upload has already put a file in
  stays). The folders it makes are mode 0750 and the file 0640 (before the
  umask).
- **Bounded in time, too.** With an inbox on, Node's request timeout, which
  would cut a large upload, is replaced: a refusal made before a body is read
  closes the connection; a `POST /mcp` body has 30 s; an upload that has
  signed in may not go quiet for a minute, nor take longer than a call may.
- **A bounded cost.** An upload over `MCP_HTTP_FILES_MAX_BYTES` is refused, and
  the relay moves nothing over `MCP_RELAY_MAX_FILE_BYTES`. With
  `MCP_HTTP_FILES_MAX_AGE_MIN` the folders do not grow without end either: a
  file last written longer ago than that is deleted, only ever a regular file
  found below the folders (a link is neither followed nor deleted), and never
  one an upload is still writing.
- **The relay holds the server's tokens, and nothing else of the server's.**
  Its clients present their own tokens to it. With
  `MCP_RELAY_UPSTREAM_TOKENS_DIR` it holds one upstream token per client and
  sends each client's calls and files under that client's token only, so the
  server's `MCP_CLIENT_MAX_ACCESS` (which holds its tool calls and keeps it
  from the file endpoints but for its own calls' files, so a held client's
  call that names a file is not made) and audit line see the client that
  really called; it refuses to start when a client would have no token of its own or
  two would share one, and never sends one client's token for another's. With
  `MCP_RELAY_UPSTREAM_TOKEN_FILE` every client shares one token and one
  client's rights upstream, and so each other's saved files when that client
  is held to a ceiling, and the relay warns at start when it has more than
  one. The log has a line per file (direction, path, size, the start of the
  hash) and never bytes, tokens or arguments.
  Plain `http://` to an upstream that is not on this machine would carry the
  token and the files in the clear: the relay refuses to start with one unless
  `MCP_RELAY_ALLOW_PLAIN_HTTP=1` says the network is encrypted already.

## The network

- **HTTP listens on loopback only** (`127.0.0.1`), on one route, `POST /mcp`,
  unless `MCP_HTTP_HOST` binds another address for a server in a container,
  and then `MCP_HTTP_ALLOWED_HOSTS` must name the hosts it answers.
- **Every request carries a bearer token**, one per client
  (`MCP_HTTP_TOKENS_DIR/token-<client>`), compared in constant time against
  every token, so the time taken does not say which was nearly right. The
  client's name is what the audit line, the rate limit and the per-client
  ceiling count. A server with an HTTP port and no token refuses to start.
- **A web page cannot call it.** A browser cannot send `Authorization` without
  a CORS preflight, which gets a 401 with no CORS headers. A `Host` other than
  `127.0.0.1:<port>` or `localhost:<port>` (and the names in
  `MCP_HTTP_ALLOWED_HOSTS`, when set) gets a 421, which stops DNS rebinding.
- **Limits**: body size, request time, and a per-client rate
  ([configuration.md](configuration.md#limits-http)).
- **Egress**: `MCP_EGRESS_ALLOW` narrows outbound fetches to the server's
  hosts, refused before a connection is made. The OS sandbox is the outer wall
  ([below](#running-a-server-as-a-service)).

### A public server

`MCP_HTTP_PUBLIC_HOSTS` replaces the tokens: anyone who reaches the public
address through the reverse proxy in front may call the server, with no
sign-in, as ChatGPT and Claude do when they connect to a server by its URL
alone. Because anyone can, the server refuses to start unless every tool a
call could run is `read`; a `write` or `money` tool may stay registered only
when a `read` ceiling (`MCP_MAX_ACCESS=read`) refuses every call to it, and
the startup check asks the same function the guard refuses calls by. Read is not public: a read tool over a mailbox would read it
to anyone, so make public only a server whose data already is. Each caller's
address has its own rate limit, taken from the header the proxy sets, with
the map of callers bounded so that a flood of addresses cannot grow memory.
The audit line names every caller `public` and never logs an address. The
server still listens on loopback only; TLS, the firewall and any static page
are the proxy's, and `Host` headers other than the public names and loopback
get a 421. File roots are refused, since anyone could read them
([configuration.md](configuration.md#a-public-server-with-no-sign-in)).

## Secrets

- **A credential comes from a file** named by a variable (or the value itself,
  for a local run), never from a default path
  ([conventions](configuration.md#conventions)).
- **An echoed credential is blanked.** Some upstreams echo the request's
  `Authorization` in their body. The kit's HTTP layer blanks a bearer token or
  a Basic pair in an error body, and in the preview of a body that was not the
  expected JSON, before either can reach a tool result.
- **A sign-in link carries nothing secret.** A link the client offers (an MCP
  URL elicitation, [architecture.md](architecture.md#links-a-person-opens)) is
  the URL the result carries anyway: a `state` and a PKCE challenge, never a
  verifier, a code or a token. The client shows the whole URL before opening
  it, and the page is between the person and the provider. The address the
  browser lands on comes back through `complete_*`, matched by its `state`,
  and its code is useless without the verifier the server kept. Who opened the
  page is checked by the provider and the server, not the link: a Google grant
  is refused unless approved as the account named, ANAF needs the qualified
  certificate, and the trade register answers from the person's own portal
  session.
- **Grants are never world-readable.** A grant given through a server's own
  consent tools is written atomically, with mode 0600 set on the temporary
  file before the rename.
- **Tests cannot reach a real credential.** Every test runs with an
  environment cut down to an allowlist, a temporary `HOME`, and a `fetch` that
  refuses anything but loopback.

## Running a server as a service

Over HTTP, run each server as its own system user, with credentials only it
can read, its own state directory, and a sandbox: no capabilities, a read-only
system, a private `/tmp`, the `@system-service` system calls, and no private
networks. [deploying.md](deploying.md#as-a-systemd-service) has a unit that
does all of it, and scores it with `systemd-analyze security`.

# Configuration

The environment variables every server shares, with their defaults, and the
conventions a server's own variables follow. A server's own variables (its
credentials, its accounts) are in its README, under Configuration.

## Conventions

| What | Where the server finds it |
|---|---|
| A secret | In a file. A single secret (an API key, a password) is named by a variable ending in `_FILE` that holds its path; for a local stdio run, the same name without `_FILE` takes the value itself. A credential that is a JSON file or a folder of files is named by its path. The server's README says which. |
| State it writes itself: token caches, grants given through its own consent tools, stores | `<SERVER>_STATE_DIR`, else systemd's `STATE_DIRECTORY` when the unit has one, else `$XDG_STATE_HOME/mcps/<server>`, which is `~/.local/state/mcps/<server>` by default (`%APPDATA%\mcps\<server>` on Windows). |
| Files it hands back | Its outbox, named in its README: usually `<SERVER>_OUTBOX_DIR`, else an `outbox` folder in its state directory. |
| The time zone of calendar dates | Its own `..._TIME_ZONE` variable where it has one, else the process's zone (`TZ`, else the system's). Servers for Romanian institutions (ANAF, ONRC, BNR) use Romania's zone. |
| Which of its tools it serves, for a server with toolsets (google's products, porkbun's areas) | `<SERVER>_TOOLSETS` where it has toolsets: the toolsets to load, separated by commas. Unset, empty or `all` loads every one; the tools of the others are not registered at all. Its README lists the names. |

Four rules hold everywhere:

- **No credential has a default.** A server reads its environment and nothing
  else: no config file, no assumed path. Without its credential it still
  starts and lists its tools; the tools that need it answer with a `config`
  error naming the variable to set. So a client always sees what a server
  offers, and a misconfigured deployment says what is missing.
- **A named file must be there.** A `_FILE` variable that points at a missing
  or empty file is a configuration error, never a quiet fallback to the plain
  variable.
- **Empty is unset.** A variable set to an empty value counts as unset, with
  the same default: an installer that asks for each setting (a plugin's
  settings dialog) passes one nobody filled in as an empty string.
  `check:docs` starts every server that way and holds it to the same tools.
- **A setting the server cannot read stops it.** A port that is not a port, an
  unknown access class or confirmation mode, a limit that is not a positive
  number, a time zone that does not exist, or a toolset the server does not
  have ends the process at startup, with a message naming the variable.

## Shared variables

Read by `@foreverworks/mcp-kit`, so by every server.

### Transport

| Variable | Default | Meaning |
|---|---|---|
| `MCP_HTTP_PORT` | unset: stdio | Serve Streamable HTTP on `127.0.0.1:<port>/mcp` (the path is `MCP_HTTP_PATH`) instead of stdio (or on `MCP_HTTP_HOST`). `0` picks a free port, which the startup line on stderr names. |
| `MCP_HTTP_PATH` | `/mcp` | The one path the HTTP listener answers `POST` on, for a proxy that gives each server its own path on one host (`/bnr`, `/ecb`). It starts with a slash, has no trailing slash, query or fragment, and no `.` or `..` segment; anything else stops the start. Any other path gets a 404, and a `GET` on this one a 405. Setting it without `MCP_HTTP_PORT` stops the start. |
| `MCP_HTTP_HOST` | `127.0.0.1` | The address the HTTP listener binds: an IP address (`0.0.0.0` for every IPv4 interface, `::` for every interface, or one interface's address) or `localhost`, not a name to resolve. For a server in a container, reached over a private network on a published port; [below](#a-server-in-a-container). Any address but a loopback one (`127.x.x.x`, `::1`, `localhost`) needs `MCP_HTTP_ALLOWED_HOSTS` (or `MCP_HTTP_PUBLIC_HOSTS`), or the server refuses to start. |
| `MCP_HTTP_ALLOWED_HOSTS` | | The `Host` header values the server answers besides `127.0.0.1:<port>` and `localhost:<port>`, separated by commas: `name` for that name on any port (or none), `name:port` for that port only, as the client writes it. A DNS name or an IPv4 address, compared without regard to case. It works with bearer tokens: the Host check stays, and a request still needs its token. Any other `Host` gets a 421. |
| `MCP_HTTP_TOKENS_DIR` | | A directory of `token-<client>` files, one bearer token per client; other files in it are ignored. The client's name is what the audit line, the rate limit and `MCP_CLIENT_MAX_ACCESS` count. An empty file is a client this deployment does not have. |
| `MCP_HTTP_TOKEN_FILE` | | One token file, for one client, when there is no directory. |
| `MCP_HTTP_TOKEN_CLIENT` | `default` | The client name for `MCP_HTTP_TOKEN_FILE`. |
| `MCP_HTTP_PUBLIC_HOSTS` | | Instead of tokens: serve anyone, with no sign-in, as these public host names (`rates.example.com`), separated by commas, each with `:<port>` if clients reach it on a port other than 443. Only for a server whose tools all read; [below](#a-public-server-with-no-sign-in). |
| `MCP_HTTP_CLIENT_IP_HEADER` | unset: the connection's address | With `MCP_HTTP_PUBLIC_HOSTS`: the header your proxy puts each caller's address in (`cf-connecting-ip`, `x-forwarded-for`), so each address has its own rate limit. |
| `MCP_HTTP_SHARED_EGRESS` | | With `MCP_HTTP_PUBLIC_HOSTS`: address ranges in CIDR form, separated by commas, that a platform calls from on behalf of all its users (Claude's: `160.79.104.0/21,153.61.208.0/20`). Each range has its own bucket. Every caller in one range counts under one limit, `MCP_HTTP_SHARED_RATE`, instead of one address's; [below](#a-public-server-with-no-sign-in). |
| `MCP_HTTP_SHARED_RATE` | `MCP_HTTP_RATE`'s default, `20/2000` | `<per second>/<burst>` for each range in `MCP_HTTP_SHARED_EGRESS`, for all its callers together. |
| `MCP_HTTP_UNMETERED_TOKEN_SHA256` | | With `MCP_HTTP_PUBLIC_HOSTS`: the SHA-256 digests (64 hex digits, as `sha256sum` prints them), separated by commas, of tokens whose holders skip the rate limit, for your own clients. A request with `Authorization: Bearer <token>` whose digest is listed is let past the rate limit and nothing else; [below](#a-public-server-with-no-sign-in). |
| `MCP_HTTP_OAUTH_ISSUER` | | Instead of tokens: people sign in through this OAuth authorization server (`https://auth.example.com/realms/mcp`), written exactly as its metadata's `issuer`. For Claude's and ChatGPT's connectors and any client that speaks MCP authorization; [below](#sign-in-with-oauth-for-remote-connectors). |
| `MCP_HTTP_OAUTH_RESOURCE` | | With `MCP_HTTP_OAUTH_ISSUER`, required: this server's public URL, exactly as clients connect to it (`https://mcp.example.com/mcp`). It is the `resource` of the metadata, the audience tokens must carry, and a `Host` the listener answers. |
| `MCP_HTTP_OAUTH_AUDIENCE` | the resource | What a token's `aud` must contain, for an authorization server that cannot put the resource's URL there (an API identifier such as `api://rates`). |
| `MCP_HTTP_OAUTH_SCOPES` | none | Scopes every token must carry, separated by spaces or commas, also published as `scopes_supported`. A token without one gets 403 `insufficient_scope`. |
| `MCP_HTTP_OAUTH_INTROSPECTION_CLIENT_ID` | unset: tokens are JWTs | For an authorization server that issues opaque tokens: this server's client id at its introspection endpoint (RFC 7662). Each request's token is then checked there instead of against the issuer's keys. |
| `MCP_HTTP_OAUTH_INTROSPECTION_SECRET_FILE` | | That client's secret, from a file (`MCP_HTTP_OAUTH_INTROSPECTION_SECRET` for a local run). |

Over HTTP one of the two token settings, or `MCP_HTTP_OAUTH_ISSUER`, or
`MCP_HTTP_PUBLIC_HOSTS`, is required, and the directory wins when both token settings are set. Without
any the server refuses to start, because loopback is open to every process and
browser on the machine; it also refuses a token shorter than 16 characters,
and a directory whose token files are all empty. Tokens are read once, at
startup, so a new or changed one takes a restart. [auth.md](auth.md) has what
else is possible and planned.

#### A server in a container

A server in a container listens on the container's own network, so
`127.0.0.1` inside it is out of reach of the published port. Bind every
interface and name the `Host` values clients reach it by:

```bash
docker run --rm -e MCP_SERVER=bnr -e MCP_HTTP_PORT=8080 -e MCP_HTTP_HOST=0.0.0.0 \
  -e MCP_HTTP_ALLOWED_HOSTS=mcp.internal,localhost -e MCP_HTTP_TOKENS_DIR=/run/tokens \
  -v "$PWD/tokens:/run/tokens:ro" -p 127.0.0.1:8080:8080 ghcr.io/foreverworks/mcps:main
```

[Deploying](deploying.md#in-a-container) has the image and the rest.

- **The tokens stay.** `MCP_HTTP_ALLOWED_HOSTS` is not the public mode: a
  request without a bearer token gets a 401 on an allowed `Host` too, and the
  tokens are the ones of `MCP_HTTP_TOKENS_DIR` or `MCP_HTTP_TOKEN_FILE`.
- **The `Host` check is what you configure.** It stops a web page that a
  DNS-rebinding trick points at your server's address: such a page arrives
  with its own name in `Host`. So a bind address that is not a loopback one
  is refused unless you also list the names your clients use. Publish the
  container's port on the interface your clients reach, and no wider: with
  Docker, `-p 192.0.2.10:8080:8080`, or `-p 127.0.0.1:8080:8080` for this
  machine only.
- **A port in the name is exact.** `mcp.internal` accepts that name on any
  port, or none; `mcp.internal:8080` accepts it on port 8080 only. A client
  that reaches the server through a published port other than
  `MCP_HTTP_PORT` sends that port in `Host`, so list the name without one.
- **Unset, nothing changes.** Without both variables the server binds
  `127.0.0.1` and answers its two loopback names.
- **Setting either without `MCP_HTTP_PORT` stops the start**, as a public
  host does: there is no HTTP listener to configure. The startup line names
  the address bound and the extra names answered.

#### A public server, with no sign-in

For a server whose tools only read public data (BNR's exchange rates, say),
hosted at a public HTTPS address that ChatGPT, Claude or any other client
connects to with no account. Set `MCP_HTTP_PORT` and `MCP_HTTP_PUBLIC_HOSTS`,
and put a reverse proxy in front:

```bash
MCP_HTTP_PORT=8750 MCP_HTTP_PUBLIC_HOSTS=rates.example.com \
MCP_HTTP_CLIENT_IP_HEADER=cf-connecting-ip npx -y @foreverworks/mcp-bnr
```

- **Only reads may run.** Anyone can call a public server, so it refuses to
  start if a `write` or `money` tool could run, and names each one. A server
  that has some can still be made public with `MCP_MAX_ACCESS=read`: those
  tools stay listed, say they are disabled, and refuse every call. Read is
  not the same as public, though: a read tool over a mailbox reads that
  mailbox to anyone. Make public only a server whose data already is. A server
  whose tools can reach an account or a key of the operator's (anaf-efactura
  with its grant, trademarks with a TSDR key) refuses a public listener
  whatever the ceiling, unless it is started with only its toolsets that need
  neither (`ANAF_EFACTURA_TOOLSETS=registry,documents`,
  `TRADEMARKS_TOOLSETS=search`); its refusal names them.
- **It still listens on `127.0.0.1`** (unless `MCP_HTTP_HOST` says otherwise,
  for a proxy in another container). The proxy owns TLS, the firewall
  and anything static the address needs (a privacy page, files under
  `/.well-known/`). It forwards `POST /mcp` (or the path `MCP_HTTP_PATH` names, so one host can front several servers) with the public `Host` it was
  reached at, or the loopback one; any other `Host` gets a 421.
- **Each caller's address has its own rate limit** (`MCP_HTTP_RATE`). Name the
  header your proxy sets in `MCP_HTTP_CLIENT_IP_HEADER`: its last address is
  taken, the one the proxy added, so `x-forwarded-for` works when the proxy
  appends to it. Without it every request seems to come from the proxy, and
  all callers share one limit. An IPv6 caller counts as its /64.
- **A platform's users count together, not as one address.** Claude calls a
  remote connector from Anthropic's servers, from its published outbound
  ranges (`160.79.104.0/21` and `153.61.208.0/20` in December 2026, listed at
  https://platform.claude.com/docs/en/api/ip-addresses), for every one of its users (claude.ai, Desktop and the
  mobile apps alike), so a per-address limit would hold them all to one
  person's share. Name such ranges in `MCP_HTTP_SHARED_EGRESS`: every caller
  in one range then has the range's limit, `MCP_HTTP_SHARED_RATE` (by default
  the rate a token shared by many sessions gets), and callers outside keep
  their own. It is one cap for the whole range, not a rate per address in
  it: raise `MCP_HTTP_SHARED_RATE` if the platform's users outgrow it. Being
  in a range is read from the same header as the address, so a caller who can
  write that header can spend a platform's allowance: the proxy must set it
  (or append to it) on every request, and nothing but the proxy may reach the
  server. An IPv4 caller is compared as its IPv4-mapped IPv6 address, so
  `::/0` would take every caller. Check the platform's documentation for its current ranges;
  ChatGPT's change more often than Claude's.
- **Nothing identifies a caller in the log.** Every audit line names the
  client `public`, never an address. On Node the audit lines are the only
  record of use; a Worker can also count it
  ([below](#usage-counts-on-workers)).
- **Your own clients can skip the rate limit.** A status page, a scheduled
  job or anything else of yours that calls the server often would spend the
  share meant for strangers. Give it a long random token, and list the
  token's SHA-256 in `MCP_HTTP_UNMETERED_TOKEN_SHA256` (`printf %s "$TOKEN" |
  sha256sum`); the server keeps only the digest. A request that sends
  `Authorization: Bearer <token>` with a listed token skips the rate limit and
  nothing else: the same host, path, body and time limits, and the same
  tools. Its audit lines name the client `public-unmetered`, and the start is
  refused if a `write` or `money` tool could run for that client, so a ceiling
  in `MCP_CLIENT_MAX_ACCESS` for `public` alone does not do while tokens are
  listed (`MCP_MAX_ACCESS=read` covers both). A token that is not listed is
  no error: the request is a public one like any other. The token travels in
  every request, so send it over HTTPS only, and change it by listing the new
  digest beside the old one before you remove the old one.
- **Not with tokens, and not with `MCP_FILE_ROOTS`**: with no sign-in, anyone
  could read the files in a root through a tool that takes a path. The server
  refuses to start with either.

#### A public server on Cloudflare Workers

A public server can also run as a Cloudflare Worker, with no machine or
container of your own: the same tools, the same checks in the same order, the
same answers (a 421 for another host, a 404 for another path, a 405 for
anything but `POST`, a 429 with `Retry-After`, a 400 or 413 for the body, a
504 out of time) and the same audit lines, from the same code. A server that
has a Worker build has a `src/worker.ts`, which is
`export default serveWorker({ ... })` from `@foreverworks/mcp-kit/worker`
with the options its Node entry gives `serve`; bnr, ecb, anaf-efactura and
trademarks (its `search` toolset) have one.

Each server's Worker is one ES module, built by `scripts/workers.ts` with
esbuild and published by this repository's CI as a GitHub prerelease tagged
`workers-<commit>` whenever a bundle's bytes change. A release holds, per
server:

- `<server>.mjs`, the module, with everything it imports inside it except
  Node's built-in modules, which the Workers runtime provides under
  `nodejs_compat`. The version, title, home page and icon are in it, read
  from the server's package when it was built.
- `<server>.json`, the Worker's settings, which a deployment reads instead of
  repeating them: `main_module` (the module's name),
  `compatibility_date` and `compatibility_flags`, and for a server that paces
  an upstream, `durable_objects`: each Durable Object namespace binding the
  Worker takes, as its `name` and the `class_name` the module exports for it
  ([below](#pacing-an-upstream-across-isolates)); and for a server that reads
  public data, `r2_buckets` and `d1_databases`: each a list of
  `{ "name": ... }`, the binding's name in the Worker's `env` and nothing
  else, so the deployment maps the names to its own buckets and databases
  ([below](#public-data-from-r2-and-d1)). No name is used twice across all
  the bindings.
  Every public server also declares `analytics_engine_datasets`:
  `[{ "name": "MCP_USAGE", "dataset": "mcp_usage" }]`, the Analytics Engine
  dataset its usage counts go to ([below](#usage-counts-on-workers)), by its
  binding name and the dataset's own name, which the deployment binds as it
  is.
- `SHA256SUMS`, the digest of each, as `sha256sum` writes them.

Build the same thing from a checkout with
`npm ci && npm run build && npx tsx scripts/workers.ts` (into `workers/`):
the same commit gives the same bytes. `npx tsx scripts/workers-smoke.ts`
then runs each bundle in workerd, the runtime Workers run on, and calls it
over HTTP as a client would.

**Pin the module by its digest.** Download the two files of a release you
have read, check them against its `SHA256SUMS`, and deploy those bytes; never
"the latest". With OpenTofu's Cloudflare provider, for example:

```hcl
locals {
  bnr = jsondecode(file("${path.module}/workers/bnr.json"))
}

resource "terraform_data" "bnr_pin" {
  # Refuses a module whose bytes are not the ones reviewed.
  lifecycle {
    precondition {
      condition     = filesha256("${path.module}/workers/bnr.mjs") == "<the digest from SHA256SUMS>"
      error_message = "bnr.mjs is not the pinned build"
    }
  }
}

resource "cloudflare_worker_version" "bnr" {
  account_id          = var.account_id
  worker_id           = cloudflare_worker.bnr.id
  deploy              = true # all traffic to this version
  main_module         = local.bnr.main_module
  compatibility_date  = local.bnr.compatibility_date
  compatibility_flags = local.bnr.compatibility_flags
  modules = [{
    name         = local.bnr.main_module
    content_type = "application/javascript+module"
    content_file = "${path.module}/workers/bnr.mjs"
  }]
  bindings = [
    { type = "plain_text", name = "MCP_HTTP_PUBLIC_HOSTS", text = "mcp.example.com" },
    { type = "plain_text", name = "MCP_HTTP_PATH", text = "/bnr" },
    { type = "ratelimit", name = "MCP_RATE_LIMITER", namespace_id = "1001", simple = { limit = 600, period = 60 } },
    { type = "ratelimit", name = "MCP_SHARED_RATE_LIMITER", namespace_id = "1002", simple = { limit = 6000, period = 60 } },
  ]
}
```

With wrangler, the same three settings go in its configuration, and
`wrangler deploy --no-bundle` uploads the module as it is.

**The variables are the Node server's**, set as the Worker's variables (and
`MCP_HTTP_UNMETERED_TOKEN_SHA256` as a secret, if you like): at least
`MCP_HTTP_PUBLIC_HOSTS`, the names the Worker is reached by (its custom domain
or route), and `MCP_HTTP_PATH` if the route has a path of its own. With
`nodejs_compat` and a compatibility date of 2025-04-01 or later, Workers put
them in `process.env` before the module runs, so they are read once, at
startup, and server code that reads its own variables (a server's toolsets)
sees them too. A configuration a Node server would refuse is refused here
while the module loads, so the Worker is not deployed: a write tool with no
ceiling, tokens, OAuth or file roots. `MCP_HTTP_PORT`, `MCP_HTTP_HOST` and
`MCP_KEEPALIVE_MS` mean nothing on Workers and are not read;
`MCP_HTTP_CLIENT_IP_HEADER` is refused unless it is `cf-connecting-ip`, the
address Cloudflare gives every request and no client can set, which is how
the Worker tells callers apart. `MCP_HTTP_ALLOWED_HOSTS`,
`MCP_HTTP_SHARED_EGRESS`, `MCP_HTTP_SHARED_RATE`, `MCP_HTTP_RATE`,
`MCP_HTTP_MAX_BODY`, `MCP_HTTP_TIMEOUT_MS`, `MCP_MAX_ACCESS`,
`MCP_CLIENT_MAX_ACCESS` and `MCP_EGRESS_ALLOW` work as on Node.

#### Usage counts on Workers

A server with no sign-in cannot tell you whether anyone uses it. A Worker can
count, in a [Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/)
dataset of your own, **when you bind one as `MCP_USAGE`**. Without that
binding, nothing is counted and nothing is written. The release's
`<server>.json` declares it (`analytics_engine_datasets`), so a deployment
that binds what the file lists gets the counts; leave the binding out to turn
them off. The binding is read at each request. On Node there is no such sink:
the audit lines in the log are the record.

Each `initialize` request and each tool call writes one data point, from the
same audit line the log gets, with a fixed layout (a new column would only ever
go at the end). A call the server refuses after it reached the tool (a policy
refusal) is counted with that outcome; a call that answered with a question
for the person (`asked`) is counted again when the client calls back with the
answer; a request refused before any tool runs (rate limit, unknown host or
path, a malformed body) writes nothing.

| Column | Holds | For |
|---|---|---|
| `index1` | the server's name | both |
| `blob1` | the event: `tool_call` or `initialize` | both |
| `blob2` | the tool | `tool_call` |
| `blob3` | its access class | `tool_call` |
| `blob4` | how it ended (`ok`, a failure's kind, `asked`) | `tool_call` |
| `blob5` | the client label: the first product token of the request's `User-Agent` (`claude-user` of `claude-user/1.0 (...)`) | both |
| `blob6` | the client's name, as its `initialize` says | `initialize` |
| `blob7` | the client's version | `initialize` |
| `blob8` | the protocol version | `initialize` |
| `blob9` | the server's version | both |
| `double1` | the call's duration in ms (0 for `initialize`) | both |

A column an event has no value for is empty. Labels and names are lower case,
limited to `a-z`, `0-9`, `.`, `_` and `-` (anything else becomes `-`), and cut
to 40 or 60 characters; a client writes them itself, so do not take them as
proof of who called. **Never written**: the caller's address or any id of the
caller, a tool's arguments or results, bodies, any header but that
`User-Agent` label, or the `account` an audit line may name. A write that
fails is dropped and the first failure writes one line to the log; it never
changes an answer. Durations are as coarse as the audit line's.

Which clients called which tools in the last week, through Cloudflare's SQL
API (the dataset's name is the table's; `_sample_interval` makes a sampled
sum right):

```sql
SELECT blob2 AS tool, blob5 AS client, SUM(_sample_interval) AS calls
FROM mcp_usage
WHERE blob1 = 'tool_call' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY tool, client
ORDER BY calls DESC
```

**Rate limits.** The Node server's limit is a token bucket in its one
process. A Worker runs in many isolates at once, each with buckets of its
own, so the same buckets on Workers limit a caller per isolate, not per
Worker: use them only to try a Worker out. For a deployment, add Cloudflare's
Rate Limiting bindings, which the Worker uses whenever they are there:

| Binding | Keyed by | Takes the place of |
|---|---|---|
| `MCP_RATE_LIMITER` | the caller's address (an IPv6 caller's /64) | `MCP_HTTP_RATE` |
| `MCP_SHARED_RATE_LIMITER` | the range, for a caller in `MCP_HTTP_SHARED_EGRESS` | `MCP_HTTP_SHARED_RATE` |

A binding allows `limit` requests per `period`, and its period is 10 or 60
seconds. From a Node rate of `<per second>/<burst>`, take `period = 60` and
`limit = per second x 60` for the sustained rate (`10/600` becomes 600 per 60
s), or `period = 10` and `limit = per second x 10` for one closer to a short
burst; a binding has no separate burst, so the limit is also the most a caller
gets at once. Set `MCP_HTTP_RATE_LIMIT_PERIOD` to the period the bindings are
declared with (`10` or `60`, the default): a request a binding refuses gets a
429 whose `Retry-After` is that period. Cloudflare counts per location and
lets some requests over the limit while it counts, so treat a binding's limit
as approximate. Without a binding of one kind, that kind falls back to the
buckets in memory. An unmetered token skips both.

What differs from Node, all of it the runtime's:

- **Durations in the audit line are coarse.** Workers stop the clock while
  code runs and advance it on I/O, so `ms` counts the time spent waiting on
  the upstream, not the time the tool computed.
- **Input that fails a tool's schema** is checked by the SDK's Workers
  validator instead of Ajv: the call is refused the same way, and the
  message that says why can be worded differently.
- **Startup work happens once per isolate**, and Workers start isolates as
  traffic needs them, so a cold request also pays for the module to load.

##### Pacing an upstream across isolates

Some servers hold an upstream to a pace its operator asks for: trademarks
sends USPTO's search one request a second, and anaf-efactura ANAF's VAT
registry. On Node that pacer is one queue in
one process. A Worker runs in many isolates at once, each with a queue of its
own, and Cloudflare's Rate Limiting bindings count too loosely to hold an
upstream to one call a second. So a Worker whose `<server>.json` lists
`durable_objects` paces through a Durable Object when it has the binding:

| Binding | Type | Class |
|---|---|---|
| `MCP_PACER` | Durable Object namespace | `UpstreamPacer`, exported by the server's module |

Each upstream gets one object, named after it. Every isolate asks it for a
slot before a call; it hands slots out in the order it is asked, the pacer's
gap apart, and the isolate waits for its slot, so calls start the gap apart
across the whole Worker. A call whose slot would come after its deadline (the
server's timeout for that request), or behind 64 others, is refused before it
is sent, as a timed-out request, which is what the same call meets on Node
when it waits that long. The object keeps one number, when its next
slot opens, and writes it to its storage only when a slot leaves a caller
waiting, so one that reads it back after an eviction does not hand out a slot
inside the gap of those still waiting, and a pacer nobody queues on writes
nothing. Asking costs a round trip to the object per
call, a few milliseconds where it runs near the isolate. Unlike the Node
pacer, it spaces the starts of calls and does not wait for the one before to
end. Without the binding, each isolate paces its own calls, and its first
request logs that it does.

The class needs a migration that creates it, once, in the Worker that exports
it. It writes one number, and rarely, so the SQLite backend, which every plan
has, is the one to name. With OpenTofu, in the version above:

```hcl
  bindings = [
    # ... the variables and rate limits
    { type = "durable_object_namespace", name = "MCP_PACER", class_name = "UpstreamPacer" },
  ]
  migrations = {
    new_tag            = "v1"
    new_sqlite_classes = ["UpstreamPacer"]
  }
```

`cloudflare_workers_script` takes the same `bindings` entry and `migrations`
object. With wrangler:

```jsonc
{
  "durable_objects": { "bindings": [{ "name": "MCP_PACER", "class_name": "UpstreamPacer" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["UpstreamPacer"] }]
}
```

`npx tsx scripts/workers-smoke.ts` runs a paced server as two isolates bound
to one object, against an upstream of its own on the machine, and checks that
a burst split between them reaches it the gap apart, and that without the
binding it does not.

##### Public data from R2 and D1

A server whose tools answer from a dataset (a register, a list of rates by
day) does not fetch or build it inside the Worker, whose isolate has 128 MB.
The data is built outside, by the server's own code, in a scheduled job of
the deployment, and uploaded; the Worker only reads it. The bindings come
from `<server>.json`:

| Binding | Type | Used by |
|---|---|---|
| `MCP_DATA` | R2 bucket | data kept as gzip objects |
| `MCP_DB_BLUE`, `MCP_DB_GREEN` | D1 databases | data a server queries with SQL |

The Worker's code gets them with the request: `serveWorker` takes an optional
`bind(env)`, called at each request before the answer, where a server hands
its bindings to its own data code with `bucketOf(env)` and `d1Of(env, name)`
(each throws a plain error naming the binding when it is missing).

**The pointer.** Data is never overwritten in place. The job writes an object
into the idle one of two slots, `<server>/blue.<ext>` or
`<server>/green.<ext>`, checks it, and only then rewrites
`<server>/current.json`:

```json
{
  "format": "<server>/1",
  "built_at": "2026-12-01T03:00:00Z",
  "key": "<server>/green.bin",
  "bytes": 123456789,
  "sha256": "<hex of the stored object>",
  "source": { "url": "https://example.com/data.csv", "etag": "..." }
}
```

`bytes` is the uncompressed size, `sha256` the digest of the stored (gzip)
object, `source` what it was built from. The `key` is under the server's own
folder, or the pointer is refused. The `sha256` is the object's identity (a new
one means new data); the uploader checks the object against it, the Worker
does not hash what it reads. A D1 pointer has `"binding":
"MCP_DB_BLUE"` (or `GREEN`) in place of `key`, `bytes` and `sha256`. A build
that fails never reaches the pointer, so the live slot is untouched, and the
last good data keeps answering.

**Following it.** `followPointer({ server, formats, load })` keeps the data in
memory; the server's `bind(env, ctx)` hands it the bucket and the request's
context (`follower.bind(bucketOf(env), ctx)`). It reads the pointer at most
once a minute (one small `get`), calls `load(bucket, pointer)` only when the
key, digest or binding changed, and runs one load at a time. The request that
finds the data out of date answers from the data it has, and the read and the
load run in the context's `waitUntil` (without a context the request waits for
them); requests meanwhile answer from the old data too. If the load fails, or
the pointer names a `format` the code does not know, the old data stays and the
answer carries a `stale` sentence saying why. With no data ever loaded, the
request fails with a clear error. So one request per minute, at most, re-reads
the pointer.

Objects are stored as gzip bytes, and `gunzipInto(body, bytes)` reads one into
a single array of exactly the pointer's `bytes` (at most 512 MiB), so the heap
never holds the data twice while loading; it throws when the object is longer
or shorter, and cancels the source on any failure. **A reload holds the old
data and the new for a moment, about twice the heap**, against the isolate's
128 MB: check the heap after loading the real data, and size the dataset for
two copies.

**A pack, for data that does not fit whole.** When an answer needs a small part
of the data, the object can be a pack (`dataPack.ts` in the kit): each part is a
gzip member of its own, one after the other, and the last one is the catalog,
which says where each part stands. The pointer's `source.catalog` says where the
catalog stands. `openDataPack(bucket, pointer)`, called in `load`, reads the
catalog alone, and `pack.read(name)` one part, each with a range read
(`bucket.get(key, { range: { offset, length } })`). So a reload costs two small
reads, and the heap holds the parts in use, not the data. The whole is still one
valid gzip file, and is uploaded and checked like any other object.

A slot is written again two builds later, and an isolate that slept that long
still has the old catalog. Every read compares the object's etag with the one
the catalog came from, and throws `PackReplacedError` when they differ: the
server calls `follower.renew()`, which reads the pointer again now and waits for
the new pack, and reads once more from it.

**The builder.** `writeDataObject({ dir, server, format, ext, bytes, source })`,
from the main entry of `@foreverworks/mcp-kit`, gzips the data (level 9, the
same bytes for the same Node and zlib) into `<dir>/<server>.<ext>.gz` and writes
`<dir>/pointer.json` without its `key`, which the job adds when it uploads the
object to the idle slot. `writeDataPack({ ..., parts: [{ name, bytes, about }] })`
does the same for a pack; `about` is copied into the catalog, for what a reader
wants to know of a part before it reads it. A server's builder is a command the job runs
(`npx tsx servers/<server>/scripts/build-data.ts --out <dir>`) that exits
non-zero on any failure.

`npx tsx scripts/workers-smoke.ts` runs a server that declares `r2_buckets` or
`d1_databases` under Miniflare, which provides the bindings in memory, with the
same checks as any other server (the Durable Object pacer checks run only under
workerd). It seeds them first from the optional
`servers/<server>/scripts/worker-seed.ts`, which exports
`seed(): Promise<{ r2?: Record<string, Uint8Array>; d1?: Record<string, string> }>`:
object keys to bytes for the bucket, and for each D1 binding SQL with one
statement per line.

#### Sign-in with OAuth, for remote connectors

Claude's custom connectors (claude.ai, Desktop, mobile), ChatGPT's apps and
most IDE clients add a remote server by its URL alone and sign the person in
with OAuth, as the MCP specification describes: they cannot be handed a static
token. With `MCP_HTTP_OAUTH_ISSUER` the server becomes an OAuth resource
server, and an authorization server you already run or rent does the signing
in. The server never sees a password and registers no clients itself.

```bash
MCP_HTTP_PORT=8750 \
MCP_HTTP_OAUTH_ISSUER=https://auth.example.com/realms/mcp \
MCP_HTTP_OAUTH_RESOURCE=https://mcp.example.com/mcp \
npx -y @foreverworks/mcp-bnr
```

What a client meets, step by step:

1. Its first request has no token and gets `401` with
   `WWW-Authenticate: Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"`.
2. That document (RFC 9728) names the resource and its one authorization
   server. The server publishes it at that path, at the same path for its own
   route (`MCP_HTTP_PATH`), and at the bare `/.well-known/oauth-protected-resource`,
   so the proxy forwards `GET /.well-known/oauth-protected-resource*` too.
3. The client registers with the authorization server (a Client ID Metadata
   Document, or dynamic client registration), signs the person in with PKCE
   and asks for a token for the resource (RFC 8707).
4. Every request then carries that token, and the server checks it: a JWT
   against the issuer's keys (found through its RFC 8414 or OpenID metadata),
   or an opaque token at its introspection endpoint. The issuer, the audience
   (this server and no other: a token for another API is refused), the expiry
   and `MCP_HTTP_OAUTH_SCOPES` must hold, else `401 invalid_token` (or `403
   insufficient_scope`) with the reason in `error_description`.
5. The token's `sub` (else its client id) is the caller's name, in place of a
   token file's client: in the audit line, the rate limit and
   `MCP_CLIENT_MAX_ACCESS`. A tool reads the whole identity (issuer, subject,
   client, scopes, expiry) with the kit's `callerIdentity()`.

**What the authorization server must do.** Any that follows OAuth 2.1 and the
MCP profile works; [auth.md](auth.md#options) compares Keycloak, Auth0,
WorkOS, Stytch, Descope and others. Check these before you connect a client:

- **Publish its metadata** at `/.well-known/oauth-authorization-server` or
  `/.well-known/openid-configuration`, with `jwks_uri` (or
  `introspection_endpoint` for opaque tokens).
- **Let clients register.** Claude and ChatGPT prefer a Client ID Metadata
  Document (the server fetches the client's own JSON from its HTTPS
  `client_id`) and fall back to dynamic client registration (RFC 7591). With
  neither, register the client by hand and give its id to the connector's
  advanced settings.
- **Accept the callback** of each client you use. Claude's apps (claude.ai,
  Desktop, mobile) use `https://claude.ai/api/mcp/auth_callback`, and Claude
  Code a loopback address on any port. ChatGPT uses
  `https://chatgpt.com/connector_platform_oauth_redirect` with an
  authorization server that identifies itself in its answers (RFC 9207), else
  `https://chatgpt.com/connector/oauth/{callback_id}`; its management page
  shows the exact one. (Read in each vendor's documentation in December 2026.)
- **Require S256 PKCE**, and **put the resource in `aud`**: a token for this
  server must name `MCP_HTTP_OAUTH_RESOURCE` (or `MCP_HTTP_OAUTH_AUDIENCE`)
  in its audience, and carry `exp`. Many servers do this from the RFC 8707
  `resource` parameter the client sends; others need an audience mapper or an
  API whose identifier is the resource's URL.
- **Sign with a key pair** (RS256, PS256, ES256, EdDSA and their larger
  variants). A token signed with a shared secret (HS256) is refused: checking
  it would mean this server holds the key that makes tokens.

**Who gets in is the authorization server's decision.** Everyone it signs in
with a token for this resource may call the tools, and they share this
server's own grants upstream (one Google account, one ANAF certificate): keep
sign-in to the people who may act with them, and use `MCP_MAX_ACCESS` or
`MCP_CLIENT_MAX_ACCESS` (by subject) for the rest. Grants of each person's own
are not built yet ([auth.md](auth.md#directions)).

- **The proxy and the network.** As for a public server: the proxy owns TLS,
  forwards `POST` on the route and the `GET`s of step 2 with the public
  `Host`, and the listener stays on `127.0.0.1` unless `MCP_HTTP_HOST` says
  otherwise. The resource's host is a `Host` it answers; it needs no
  `MCP_HTTP_ALLOWED_HOSTS`.
- **Egress.** With `MCP_EGRESS_ALLOW` set, the issuer's host is allowed
  without being listed; keys or an introspection endpoint on another host must
  be listed.
- **When the authorization server is down**, requests get `500
  server_error` (a token is never refused because the server could not check
  it) and the startup line still appears: the metadata is read on the first
  request, and a failed read is tried again 30 seconds later. With
  introspection, an answer is reused for up to a minute (never past the token's
  expiry), so a burst of requests is not a burst at the authorization server.

#### Trying it with the OAuth testbed

[packages/oauth-testbed](../packages/oauth-testbed/README.md) is a throwaway
authorization server with one user and a `whoami` server that shows who a
token says is calling. Put both behind HTTPS, add the `whoami` server as a
custom connector, sign in, and call the tool: if it answers with your test
user, the client, the authorization server and this server agree. The
`whoami` server reads the variables above; the authorization server reads
these:

| Variable | Default | Meaning |
|---|---|---|
| `OAUTH_TESTBED_COMMAND` | | `issuer` or `whoami` (or `hash-password`), when the command line cannot say it, as in the container image (`MCP_SERVER=oauth-testbed`). |
| `OAUTH_TESTBED_ISSUER` | required | The issuer's public address, exactly as clients reach it (`https://auth.example.com`). It is the `iss` of every token. |
| `OAUTH_TESTBED_RESOURCES` | required | The MCP server addresses tokens may be for, separated by spaces or commas. A request for any other is refused (`invalid_target`); one that names none gets the first. |
| `OAUTH_TESTBED_PASSWORD_SCRYPT` | required | The test user's password as `oauth-testbed hash-password` writes it (it reads the password on stdin). Only the hash is configured, never the password. |
| `OAUTH_TESTBED_USER` | `tester` | The test user's name, which becomes the token's subject. |
| `OAUTH_TESTBED_REDIRECT_URIS` | any | The only callback addresses a client may use. Set it on anything reachable from the internet: Claude's is `https://claude.ai/api/mcp/auth_callback`. |
| `OAUTH_TESTBED_ACCESS_TOKEN_TTL` | `600` | Seconds an access token lasts, 30 to 86400. Short, so a refresh happens while you watch. |
| `OAUTH_TESTBED_HOST` | `127.0.0.1` | The address the issuer listens on. |
| `OAUTH_TESTBED_PORT` | `8080` | The port the issuer listens on. |
- **Not with tokens, public hosts or the file endpoints**: a server signs
  callers in one way, and the file endpoints' downloads are keyed to a token
  file's client. The server refuses to start with any of them.

### Files to and from another machine

A server that runs on another machine than its clients no longer shares their
disk, so a file a tool saves is on the wrong disk to be read, and a file a tool
takes by path is not on its disk. The server's HTTP listener can carry those
files, and [`mcp-relay`](../packages/mcp-relay) puts them where the client
expects: it listens on the client's machine like the server, and moves the
files with each call. Both parts are off unless you set a variable.

On the server (`MCP_HTTP_PORT` and tokens needed; not with
`MCP_HTTP_PUBLIC_HOSTS`):

| Variable | Default | Meaning |
|---|---|---|
| `MCP_HTTP_FILES_OUTBOX` | unset: off | An absolute folder. Switches on `GET /files/outbox/<path>`, which streams a file below it with `Content-Length`, `Content-Type` and `X-Content-SHA256`. Set it to the folder the server's tools save to. |
| `MCP_HTTP_FILES_INBOX` | unset: off | An absolute folder. Switches on `PUT /files/inbox/<path>`, which writes a file below it, whole or not at all, with mode 0640, making the folders on the way, and answers `{ "path", "size", "sha256" }`. A request that carries `X-Content-SHA256` is refused (422) when the bytes differ, and nothing is kept. Set it to a folder in `MCP_FILE_ROOTS`. |
| `MCP_HTTP_FILES_MAX_BYTES` | `268435456` (256 MiB) | The largest file the inbox takes; a larger one gets a 413. Needs `MCP_HTTP_FILES_INBOX`. |
| `MCP_HTTP_FILES_HELD_MAX_AGE_MIN` | `MCP_HTTP_FILES_MAX_AGE_MIN`, else `1440` (24 hours) | A whole number of minutes above zero: how long a client held to a ceiling (`MCP_CLIENT_MAX_ACCESS`) may fetch a file one of its own calls handed back ([below](#files-to-and-from-another-machine)). Needs `MCP_HTTP_FILES_OUTBOX`; does nothing while no client has a ceiling. |
| `MCP_HTTP_FILES_MAX_AGE_MIN` | unset: files stay | A whole number of minutes above zero. A file below either folder that was last written longer ago than this is deleted, and so is a folder it leaves empty (never the folder itself). Needs `MCP_HTTP_FILES_INBOX` or `MCP_HTTP_FILES_OUTBOX`. |

With neither folder set these routes do not exist: a request for one gets the
404 any unknown route gets. With either set, a request needs the same bearer
token and `Host` as `/mcp`, counts against the same rate limit, and may only
name a regular file whose real path is inside the folder; a path that fails
that (an unsafe name, a missing file, a link out, a folder, a file the server
cannot read) gets the same 404 that says nothing about why. What else an
upload is told is about the request: 400 (a malformed `X-Content-SHA256`), 409
(a folder is where the file would go), 413, 422 and 405 for the other method.
A refused or broken upload leaves no file and takes away the folders it made.

**Clearing the folders.** On a plain install the operating system's own clean-up
(systemd-tmpfiles, for one) keeps the two folders from growing. A server in a
container whose folders are tmpfs has nothing of the kind: no file is ever
deleted, the folders fill, and tmpfs pages count against the container's
memory limit. Set `MCP_HTTP_FILES_MAX_AGE_MIN` there. It is safe because the
client keeps its own copy of every file; the server's copy is only in
transit, so give it longer than a tool takes to save a file and the client to
fetch it (a few hours is generous when a relay does the fetching). The server
looks once when it starts and then every quarter of the age, never oftener than
every minute nor rarer than every hour. A file counts by when it was last
written, so one an upload is still writing is never taken, and links are
neither followed nor deleted. A sweep that fails writes one `files {...}` line
with the system's error code and the next goes on. Unset, nothing is deleted
and nothing runs.

**A client with a ceiling gets only its own files.** A client named in
`MCP_CLIENT_MAX_ACCESS` (at any class, `money` too) may fetch from the outbox
exactly the files its own calls handed back: a `read` tool that saves an
attachment, an invoice archive or a downloaded document and links it in its
result. That grants nothing the call did not: a tool within the client's
ceiling made the file for it. Everything else it asks of the endpoints gets a
403 and a plain sentence that says why: its calls are limited by a ceiling,
and files cross outside the tool calls that ceiling checks. That covers every
upload, a file another client's call saved (even when a result of its own
links it), a guessed path, a folder, a path out of the outbox, and its own path
once another file or a link is there. The refusal says nothing of what the
folders hold, and an upload it refuses is read and thrown away, never stored.

The server remembers which files each held client's calls handed back, in
memory: at most 10,000 per client (the oldest go first), each for
`MCP_HTTP_FILES_HELD_MAX_AGE_MIN` minutes. Unset, that is as long as
`MCP_HTTP_FILES_MAX_AGE_MIN` keeps the files, or 24 hours when that is unset
too; an outbox that keeps its files for 30 days can keep the records as long
without a sweep deleting anything. A record names the file as it was written
(device, inode, size, modification and change time), so a file put at the
same path later, even by another client's call while this one runs, is not
the one recorded. The change time is part of it on purpose: a deployment step
that later changes the file's mode, group, ACL or security label, or makes a
hard link to it, makes it unfetchable for the held client, which fails
closed; run such a step on the folder before the server writes, or not on
these files. A restart forgets every record:
a held client that fetches a file its call made before the restart gets the
403, and the way on is to call the tool again. Behind a relay that fetch
happens right after the call, so only a restart in that moment costs
anything: the result's note names the file, and calling the tool again brings
it. There is no setting to lift the rule. If a held client needs a
tool that takes a file, give it a server of its own, or take its entry out of
`MCP_CLIENT_MAX_ACCESS`. A client with no entry keeps the endpoints as they
were, and `MCP_MAX_ACCESS` (one ceiling for every client of the server) does
not close them.

Node's 30 s limit on a request's arrival would cut a large upload short, and it
cannot be lifted for one route, so with an inbox on it is replaced by limits
where each request is known. Everything that is refused before its body is read
(no token, another `Host`, an unknown route, the rate limit) closes the
connection, so a body that never comes holds nothing; the body of `POST /mcp`
has 30 s (or `MCP_HTTP_TIMEOUT_MS`, if less); and an upload that has signed in
may not go quiet for a minute (or `MCP_HTTP_TIMEOUT_MS`, if less) nor take
longer in all than `MCP_HTTP_TIMEOUT_MS`. With no inbox, nothing changes.
Every transfer leaves a `files {...}` line on stderr (the direction, the
outcome, and for a file that moved its path, size and the start of its
SHA-256). [Deploying](deploying.md#a-server-on-another-machine) shows it in
use; [security](security.md#files-to-and-from-another-machine) has what it
guarantees.

On the relay (it also reads the listener variables above: `MCP_HTTP_PORT`,
`MCP_HTTP_HOST`, `MCP_HTTP_ALLOWED_HOSTS`, `MCP_HTTP_TOKENS_DIR` or
`MCP_HTTP_TOKEN_FILE`, and the [limits](#limits-http)):

| Variable | Default | Meaning |
|---|---|---|
| `MCP_RELAY_UPSTREAM` | required | The base URL of the server (`https://mcp.example.com`), without `/mcp`. |
| `MCP_RELAY_UPSTREAM_TOKEN_FILE` | one of the two is required | The file holding the bearer token the server accepts from the relay, one for all the relay's clients: the server sees them as a single client. Set this or `MCP_RELAY_UPSTREAM_TOKENS_DIR`, never both. With more than one client the relay says so at start. |
| `MCP_RELAY_UPSTREAM_TOKENS_DIR` | one of the two is required | A folder with an `upstream-<client>` file for each client the relay accepts (`upstream-default` for a relay with one client token in `MCP_HTTP_TOKEN_FILE`), each holding the token the server knows that client by, so the server holds each client to its own rights. The relay refuses to start when a client has no file, or a blank one, or two clients have the same token. Read once, at start. Files for other clients, and `token-*` files, are ignored. |
| `MCP_RELAY_INBOX` | unset: no file goes up | An absolute folder, the same path as the server's inbox. A file in it that a call's arguments name by absolute path is uploaded before the call. |
| `MCP_RELAY_OUTBOX` | unset: no file comes down | An absolute folder, the same path as the server's outbox. A file a result links there with a `file:` URI is fetched before the result is passed on. |
| `MCP_RELAY_MAX_FILE_BYTES` | `268435456` (256 MiB) | The largest file the relay moves, up or down. |
| `MCP_RELAY_ALLOW_PLAIN_HTTP` | unset: refused | `1` allows an `http://` upstream on a host that is not this machine; the token and the files then cross the network as they are, so only on a network that is encrypted already (a VPN, an overlay). |

### Limits (HTTP)

| Variable | Default | Meaning |
|---|---|---|
| `MCP_HTTP_MAX_BODY` | `4194304` (4 MiB) | The largest request body, in bytes; a larger one gets a 413. |
| `MCP_HTTP_TIMEOUT_MS` | `900000` (15 min) | The longest a request may take before a 504. |
| `MCP_HTTP_RATE` | `20/2000` | `<per second>/<burst>` per client, or per caller's address on a public server, as a token bucket; a request over it gets a 429 with `Retry-After`. The burst covers every session of one token reconnecting at once after a restart (about six requests each); set a public server's lower. |
| `MCP_HTTP_RATE_LIMIT_PERIOD` | `60` | On Cloudflare Workers only: the period, `10` or `60` seconds, that the Rate Limiting bindings `MCP_RATE_LIMITER` and `MCP_SHARED_RATE_LIMITER` are declared with, which is the `Retry-After` of a request they refuse; [above](#a-public-server-on-cloudflare-workers). |

### Network

| Variable | Default | Meaning |
|---|---|---|
| `MCP_EGRESS_ALLOW` | unset: no limit | The hosts the process may fetch from, separated by commas: `api.example.com`, or `*.example.com` for its subdomains (not `example.com` itself); an IPv6 address is written without brackets. A request to any other host fails before a connection is made. Only the address a request starts at is checked: a redirect that a listed host answers with is followed to wherever it points, so the list does not stop a host you trust from sending the server elsewhere. A hostname check in the connector of the undici Agent (the one `MCP_KEEPALIVE_MS` builds) would close that; it is not built. Raw sockets and child processes are not covered; sandbox those at the OS level. |
| `MCP_KEEPALIVE_MS` | Node's 4 s | How long idle upstream connections stay open, so a service answering calls seconds apart does not pay a TLS handshake each time. A value that is not a positive number leaves Node's default. |

### What tools may do

Each tool's class (`read`, `write` or `money`, from its server's policy) is in
`tools/list`: in the standard annotations (`readOnlyHint`, `destructiveHint`)
and in `_meta["foreverworks.com/access"]`.

| Variable | Default | Meaning |
|---|---|---|
| `MCP_MAX_ACCESS` | `money` | The highest class this server runs: `read`, `write` or `money`. A tool above it is still listed, says it is disabled, and refuses every call (`access_denied`). |
| `MCP_CLIENT_MAX_ACCESS` | | Lower ceilings for named clients, as `client=class` pairs separated by commas (`mail-reader=read,bob=write`). The client is the name of the bearer token it called with (`MCP_HTTP_TOKENS_DIR`). A call above its class is refused (`access_denied`, naming the client), and so is any request to the [file endpoints](#files-to-and-from-another-machine) (403) but a download of a file its own calls handed back. Meant for another server that calls this one as its client and needs to read, not to send or pay. |
| `MCP_CONFIRM` | `client` | Who confirms with the person a `money` call, and a `write` its policy marks `confirm` (one that acts outside the computer): `client`, `elicit`, `approvals` or `none`, as below. A `confirm` write whose policy gives a `confirmWhen` predicate is asked only for the calls it selects. |
| `MCP_APPROVALS_URL` | | With `MCP_CONFIRM=approvals`, required: the MCP endpoint (Streamable HTTP) of the approval service that asks a person. Use `https`, or `http` only over a network that encrypts on its own (loopback, a WireGuard tunnel): the token travels with every question. Where `MCP_EGRESS_ALLOW` is set, this host is let through without being listed there. |
| `MCP_APPROVALS_TOKEN_FILE` | | With `MCP_CONFIRM=approvals`, required: the file holding the bearer token for that service. It is read on every question, so a rotated token needs no restart. |
| `MCP_APPROVALS_TIMEOUT_S` | `600` | How long a person has to answer, in seconds (30 to 3600). Over HTTP it must leave the call two minutes within `MCP_HTTP_TIMEOUT_MS`, or the server does not start. |
| `MCP_APPROVALS_TOOLS` | `request,await,cancel` | The service's three tool names, in that order: the one that files a question, the one that waits for its answer, the one that withdraws it. |
| `MCP_APPROVALS_REQUESTER_META` | | The `_meta` key a requester record goes under on each call to the service (`client`, `session`, `title`, `host`, `extra`), for a service that shows who asks. Unset, none is sent. |

[security.md](security.md#money-and-confirmation) explains each value of
`MCP_CONFIRM` and how each client confirms:

- **`client`**: the client asks. Each such tool also carries
  `_meta["anthropic/requiresUserInteraction"]`, which makes Claude Code ask on
  every call, whatever its permission mode.
- **`elicit`**: the server asks, through an MCP elicitation naming exactly
  what will happen. A client that cannot be asked mid-call (one without
  elicitation, or a 2025-11-25 client over HTTP) has the call refused
  (`confirmation_unavailable`).
- **`approvals`**: the server asks a person through an approval service you
  run (`MCP_APPROVALS_URL`), on their own device, and holds the call until
  they answer. The question never passes through the client or the model, so
  it holds against an agent that runs tools unasked and against a prompt
  injection. No answer in time, a no, or a service that cannot be asked
  refuses the call. The protocol is below.
- **`none`**: the annotations only, for a deployment whose money calls are
  decided elsewhere.

#### The approval service's protocol

The service is an MCP server over Streamable HTTP with a bearer token, and
three tools (`MCP_APPROVALS_TOOLS` names them):

- **request** `{ "connector": "approve", "title": "...", "params": { "action": "<line>" }, "timeout_sec": <n> }`
  files a yes-or-no question and answers, as JSON text, `{ "id": "...", "status": "pending" }`.
  `action` is the one line the server's policy writes for the call (one line,
  300 characters at most), with the server's name first.
- **await** `{ "id": "...", "timeout_sec": <n> }` waits up to `timeout_sec`
  (the server asks for 30 at most) and answers the same JSON with the current
  `status`.
- **cancel** `{ "id": "..." }` withdraws a question: the server sends it when
  nobody answered in time, when the call was cancelled while it waited, and
  when it could not read an answer.

`status` is `pending` until someone answers, `approved` or `done` for a yes;
anything else (`denied`, `expired`, `cancelled`, `failed`) is a no. A tool's
error may come as `{ "error": { "kind": "...", "message": "..." } }` text, and
refuses the call (`confirmation_unavailable`). One client may have three
questions open at once; a fourth call is refused before anything is filed, so
nobody is buried in requests until one gets a careless yes.

What the service must guarantee, since the kit cannot: that only the person
can answer, never whoever holds a token. Give the server a token of its own
at the service, allowed to ask and nothing else, and keep it out of your
agents' reach. A question the service filed while the request itself failed
(a timeout, a dropped connection) has no id the server knows, so it cannot be
withdrawn; a yes to it runs nothing.

### Files a tool takes as input

[security.md](security.md#files-going-in) explains why a file goes in by path.

| Variable | Default | Meaning |
|---|---|---|
| `MCP_FILE_ROOTS` | stdio: the folders the client shares as MCP roots (a 2025-11-25 client), else the working directory. HTTP: none, so paths are refused | The directories, separated by `:`, a tool may read a file from by `path`. A relative path in a call is taken from the first. |
| `MCP_FILE_SCRIPT` | | A command on this deployment that sends a file with its SHA-256 (`content_base64` and `sha256`). Tool descriptions name it, so a model knows how to send a file it cannot pass by path. |

### Locations

| Variable | Meaning |
|---|---|
| `STATE_DIRECTORY` | Set by systemd for a unit with `StateDirectory=`: the default state directory (the first, when it lists several). |
| `CREDENTIALS_DIRECTORY` | Set by systemd for a unit with `LoadCredential=`: where servers that read several named credentials look. |
| `XDG_STATE_HOME` | The base of the default state directory outside systemd. |
| `APPDATA` | Set by Windows: the base of the default state directory there, when `XDG_STATE_HOME` is not set. |

### Smoke scripts

A server's `scripts/smoke.ts` drives the built server over the real protocol,
by default over stdio with your environment.

| Variable | Meaning |
|---|---|
| `MCP_URL` | Drive a running server at this URL (`http://127.0.0.1:<port>/mcp`) instead. |
| `MCP_TOKEN_FILE` | The file holding the bearer token for `MCP_URL`. Unset, no token is sent, as a public server needs none. |

## Keeping this page true

`npm run check` fails when a server or package reads a variable that neither
its README nor this page documents (`scripts/check-docs.ts`), so a new shared
variable is documented here in the same change.

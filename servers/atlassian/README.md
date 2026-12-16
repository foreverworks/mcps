# <img src="icons/icon.svg" width="36" height="36" alt="Atlassian (Jira and Confluence) icon"> Atlassian (Jira and Confluence) MCP server

Search and read your [Jira](https://www.atlassian.com/software/jira) issues and
[Confluence](https://www.atlassian.com/software/confluence) pages from any AI
assistant or script, including the ones that cannot sign in to Atlassian
themselves, and, if you choose, create and change issues, pages and comments.
This server holds one sign-in to an Atlassian account, keeps it fresh, and
serves Atlassian's own hosted MCP tools to every client that presents this
server's token.

**It reads by default.** Out of the box it asks Atlassian for read and search
permissions only and offers only the tools that read. Set `ATLASSIAN_ACCESS` to
`write` and it also asks for write permissions and offers the tools that create
and change things; what is written then appears under the name of the person who
signed in. Nothing here deletes: Atlassian's tool that can delete is never
offered and its delete and manage permissions are never requested. No tool is
`money`. This server's own sign-in tools are `write`: they change only what this
server keeps on disk.

**You need** an Atlassian Cloud site with Jira or Confluence, an account on it,
and a one-time sign-in in a browser where you pick the site. Three limits come
from Atlassian, not from this server:

- An organisation's admin can block a client, or block external users, from
  using Atlassian's MCP server. If the sign-in or a call is refused for that
  reason, only the admin can change it.
- Some calls (the `search` tool, and `executeRead`) can use the site's Rovo
  credits, depending on the site's plan.
- Jira and Confluence permissions still apply: the assistant sees and changes
  only what the signed-in person can.

Tokens are kept on the machine that runs this server, in its state directory,
never printed and never sent to a client.

## What you can ask

- "Which Jira issues assigned to me are still open in project EX, and which have not moved in two weeks?"
- "Read EX-142 and its comments and tell me what is blocking it."
- "Find the Confluence page about the release checklist and summarise the steps."
- "Search Jira and Confluence for 'data retention' and list where it comes up."
- "Is the Atlassian connection still working, and does it have the permissions write access needs?"

With `ATLASSIAN_ACCESS=write`, also:

- "Create a Jira issue in EX titled 'Update the onboarding checklist' with this description."
- "Move EX-142 to In Review and add a comment saying the fix is on the staging site."

**Why a bridge, when Atlassian has its own server.** Atlassian runs its own
official remote MCP server at `https://mcp.atlassian.com/v2/mcp`. It uses OAuth
with a browser sign-in, and each connection signs in as one person. That is the
right design for a person at a desktop client. It does not fit three common
cases: a client that cannot do OAuth at all (a script, a headless agent, a
scheduled job), a setup where every client would otherwise hold its own
long-lived grant to your account, and a deployment that wants the refresh of that
grant done in one place.

This server is the bridge for those cases. It is not a replacement for
Atlassian's server and it does not scrape anything: it is an MCP client of
Atlassian's official server on one side and an ordinary MCP server on the other.

- **One grant, held server-side.** You sign in once. The access and refresh
  tokens stay in this server's state directory (file mode 0600).
- **You choose what it may do, in one setting.** `read` or `write`, decided when
  the server starts. In `read` it never requests, and so never holds, a write
  permission.
- **Nothing that deletes.** Atlassian's `executeDestructive` is withheld in both
  modes, and so is any tool Atlassian adds until someone here has read it.
- **Answers untouched.** The content of each result comes back as Atlassian sent
  it, with no rewriting.
- **Refresh handled in one place.** Atlassian rotates the refresh token on use,
  so two clients refreshing at once would break each other. Here one refresh runs
  at a time, and the new pair is saved before the new access token is used.
- **A token per client.** Over HTTP, clients authenticate to this server with its
  own bearer tokens (`MCP_HTTP_TOKENS_DIR`), one per client, which you can issue
  and revoke without touching your Atlassian sign-in. Over stdio the client is
  whoever started the process. Every client token can call the three sign-in tools
  (`begin_authorization`, `complete_authorization`, `refresh_grant`), and so can
  replace the one grant. To keep a client to reading, give it a ceiling with
  `MCP_CLIENT_MAX_ACCESS`, for example `reader=read`
  ([configuration](../../docs/configuration.md)).

## Install

<!-- install:begin -->
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Server-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect/mcp/install?name=atlassian&inputs=%5B%7B%22type%22%3A%22promptString%22%2C%22id%22%3A%22atlassian_access%22%2C%22description%22%3A%22Optional.%20read%20(the%20default)%20only%20reads%20Jira%20and%20Confluence%3B%20write%20also%20creates%20and%20changes%20issues%2C%20pages%20and%20comments.%22%7D%2C%7B%22type%22%3A%22promptString%22%2C%22id%22%3A%22atlassian_redirect_uri%22%2C%22description%22%3A%22Optional.%20Where%20the%20browser%20lands%20after%20you%20sign%20in%20to%20Atlassian%3B%20it%20need%20not%20be%20reachable.%20Defaults%20to%20a%20loopback%20address.%22%7D%5D&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40foreverworks%2Fmcp-atlassian%22%5D%2C%22env%22%3A%7B%22ATLASSIAN_ACCESS%22%3A%22%24%7Binput%3Aatlassian_access%7D%22%2C%22ATLASSIAN_REDIRECT_URI%22%3A%22%24%7Binput%3Aatlassian_redirect_uri%7D%22%7D%7D) [![Install in Cursor](https://img.shields.io/badge/Cursor-Install_Server-000000?style=flat-square&logo=cursor&logoColor=white)](https://cursor.com/install-mcp?name=atlassian&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBmb3JldmVyd29ya3MvbWNwLWF0bGFzc2lhbiJdLCJlbnYiOnsiQVRMQVNTSUFOX0FDQ0VTUyI6IiR7ZW52OkFUTEFTU0lBTl9BQ0NFU1N9IiwiQVRMQVNTSUFOX1JFRElSRUNUX1VSSSI6IiR7ZW52OkFUTEFTU0lBTl9SRURJUkVDVF9VUkl9In19) [![Download for Claude Desktop](https://img.shields.io/badge/Claude_Desktop-Download_Bundle-D97757?style=flat-square&logo=claude&logoColor=white)](https://github.com/foreverworks/mcps/releases/latest/download/mcp-atlassian.mcpb)

With Claude Code:

```bash
claude mcp add atlassian -- npx -y @foreverworks/mcp-atlassian
```

Claude Desktop (Settings, Developer, Edit Config) and most other clients read the same command as JSON:

```json
{
  "mcpServers": {
    "atlassian": {
      "command": "npx",
      "args": ["-y", "@foreverworks/mcp-atlassian"]
    }
  }
}
```

Each runs the published package on Node 22.19 or newer. VS Code and the Claude Desktop bundle ask for each setting as they add the server; leave an optional one empty. Cursor reads each from your environment instead (`${env:ATLASSIAN_ACCESS}` and so on), so set them before you start Cursor. Every setting is optional; [Configuration](#configuration) says which ones you need for which tools.

### From a clone

```bash
git clone https://github.com/foreverworks/mcps.git && cd mcps
npm ci && npm run build
claude mcp add atlassian -- node "$PWD/servers/atlassian/dist/index.js"
```

In a JSON configuration, the command is `node` and its one argument the full path of `servers/atlassian/dist/index.js`. To share one running copy between several clients over HTTP, see [docs/deploying.md](../../docs/deploying.md).
<!-- install:end -->

> [!NOTE]
> The commands above name the published package, which does not exist yet:
> this server is on `main` but has no release, so `npx` and the Claude Desktop
> bundle find nothing. Until its first release, [run it from a
> clone](#from-a-clone).

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `ATLASSIAN_ACCESS` | no | `read` (the default) or `write`. `read` asks Atlassian for read and search permissions only and offers only the tools that read. `write` also asks for the write permissions and offers the tools that create and change issues, pages and comments. Any other value stops the server at start. Changing it registers a new client at the next `begin_authorization`, and going from `read` to `write` needs a new sign-in: `health` says when the stored grant lacks a permission the access needs. |
| `ATLASSIAN_MCP_URL` | no | Atlassian's MCP server. Default `https://mcp.atlassian.com/v2/mcp`. The sign-in service is found from this address at run time, and its endpoints must sit on `https://mcp.atlassian.com` or `https://auth.atlassian.com` (or on the origin of this address, when you set another). |
| `ATLASSIAN_REDIRECT_URI` | no | Where the browser lands after you sign in. It need not be listening: you copy the address from the browser. Default `http://localhost:8978/callback`. It must be https, or http on a loopback host, or the server does not start. Changing it registers a new client at the next `begin_authorization`. |
| `ATLASSIAN_SCOPE` | no | The permissions to ask for, separated by spaces, replacing the ones the access needs. Leave it unset unless Atlassian changes its permission names: a list that omits one the access needs shows up in `health`, and one that adds a delete or manage permission is yours to answer for. Default: the permissions `ATLASSIAN_ACCESS` needs, listed under [How it works](#how-it-works). |
| `ATLASSIAN_STATE_DIR` | no | Where the grant, the registered client and the last tool list are kept. Default: `$STATE_DIRECTORY` when a systemd service sets it, else `$XDG_STATE_HOME/mcps/atlassian` (`~/.local/state/mcps/atlassian`; `%APPDATA%\mcps\atlassian` on Windows). |

The variables every server shares (the HTTP listener and its tokens, limits,
`MCP_EGRESS_ALLOW`) are in [docs/configuration.md](../../docs/configuration.md).
A process limited by `MCP_EGRESS_ALLOW` must allow `mcp.atlassian.com` and
`auth.atlassian.com`, the host of Atlassian's sign-in service.

### Connecting an Atlassian account

You do this once per deployment, from any client of this server.

1. Ask the assistant to call `begin_authorization`. It registers this server
   with Atlassian's sign-in service and returns `authorize_url`.
2. Open `authorize_url` in a browser, sign in to Atlassian, pick the site (for
   example `example.atlassian.net`) and allow access. The consent page lists
   what is asked: read and search access, and write access only in `write` mode.
   The browser then goes to `ATLASSIAN_REDIRECT_URI` (by default
   `http://localhost:8978/callback`) with `?code=...&state=...` after it. The page
   itself fails to load, because nothing listens there: that is expected.
3. Copy the whole address from the browser's address bar and give it to the
   assistant, which passes it to `complete_authorization` as `redirect_url`.
   The whole address is needed, not just the code: its `state` is checked.
   You have ten minutes from step 1.
4. Call `health`. It should say `ok: true`, the access, when the access token
   ends, and the tools Atlassian offers.

To change from `read` to `write` later, set `ATLASSIAN_ACCESS=write`, restart the
server and connect again as above: the new sign-in asks for the write
permissions. Until then `health` says the grant lacks them.

## First run

1. Call `health`. Before the sign-in it says `ok: false` and that there is no
   grant; that is the starting point, not a fault.
2. Connect the account as above.
3. Call `getAccessibleAtlassianResources`: it lists the sites the grant reaches
   and each site's `cloudId`, which most other tools take.
4. Ask for something small: `searchJiraIssuesUsingJql` or `searchConfluence`,
   then `getJiraIssue` or `getConfluenceContent` with an id from the answer.
   `getConfluenceContent` returns only a summary of a page unless its `detail`
   argument asks for more; the allowed values are in the input schema Atlassian
   publishes, which this server lists once the grant has seen Atlassian's tool
   list (`health` does that).

## Tools

Every tool is **read** or **write**; none is `money`. Atlassian's tools keep their
own names, descriptions and input fields: this server takes them from Atlassian's
own tool list, caches that list in `tools.json` in the state directory, and serves
them as given, so what you see is what Atlassian published when the list was last
read.

### This server's

| Tool | Access | What it does |
|---|---|---|
| `health` | read | Which access the server runs with, whether a grant exists and when its access token ends, whether the grant holds the permissions that access needs, whether Atlassian answers, which of Atlassian's tools are offered here, which are withheld, which need write access, which are hidden until someone has read them, and which offered ones Atlassian no longer lists. Never refreshes the grant and never prints a token. |
| `refresh_grant` | write | Refreshes the grant now, to prove the refresh token works. Calls refresh a due token by themselves; this is a check, and it rotates the grant. |
| `begin_authorization` | write | Registers this server as a client of Atlassian's sign-in service when needed, and returns the link to open in a browser to sign in to Atlassian. |
| `complete_authorization` | write | Takes the whole address the browser landed on, checks its state belongs to the sign-in begun, exchanges its code once, and stores the grant. A new client registration replaces the old one only together with the new grant. |

### Atlassian's, always offered

| Tool | Access | What it does |
|---|---|---|
| `getAccessibleAtlassianResources` | read | The Atlassian sites the grant reaches, with the `cloudId` most other tools take. |
| `atlassianUserInfo` | read | Which Atlassian account the grant belongs to. |
| `getConfluenceContent` | read | Reads a Confluence page. A summary by default; ask for more through its `detail` argument. |
| `searchConfluence` | read | Searches Confluence pages. |
| `getJiraIssue` | read | Reads one Jira issue. |
| `listJiraIssueComments` | read | Lists the comments on a Jira issue. |
| `searchJiraIssuesUsingJql` | read | Finds Jira issues with a JQL query. |
| `discover` | read | Says what Atlassian's generic `executeRead` and `executeWrite` tools can do. |
| `executeRead` | read | Runs a read-only Atlassian operation that has no tool of its own. Can use Rovo credits. |
| `search` | read | Searches across Jira and Confluence. Can use Rovo credits. |

### Atlassian's, offered only when `ATLASSIAN_ACCESS=write`

These tools change something, and it appears under the name of the person who
signed in. A client is told they are writes, so one that asks before a write asks
before these. They are listed without an access column because they are not
registered in the default `read` access, which is how the repository's documentation
check starts every server.

| Tool | What it does |
|---|---|
| `createJiraIssue` | Creates a Jira issue. |
| `editJiraIssue` | Changes the fields of a Jira issue. |
| `transitionJiraIssue` | Moves a Jira issue to another status. |
| `addOrEditJiraIssueComment` | Adds or changes a comment on a Jira issue. |
| `createConfluenceContent` | Creates a Confluence page. |
| `updateConfluenceContent` | Changes a Confluence page. |
| `executeWrite` | Runs an Atlassian operation that changes something and has no tool of its own. |

### Atlassian's, never offered

`executeDestructive` can delete, so this server does not register it in either
access. `health` lists it under `withheld` when Atlassian lists it for your
account.

A tool Atlassian adds later is not offered until someone has read it and decided
here, in the code (`src/domain/tools.ts`): `health` names it under `hidden`, so you
can see that something is waiting. This is on purpose: a bridge that forwarded
whatever Atlassian lists would hand a client a tool nobody here has read.

## Troubleshooting

**`not_authorized`**. There is no grant, or Atlassian refused the refresh token
with `invalid_grant` or `invalid_client` (for example because the account revoked
access, or an admin removed it). Only those two end a grant: a busy or failing
Atlassian (429, 5xx) answers `unreachable` or `upstream`, keeps the grant and is
worth retrying. The dead grant is dropped, so the next calls say "no Atlassian
account is connected to this server yet" at once. Connect the account again as
above.

**`health` says the grant lacks a permission.** The stored grant was signed in
under another access (usually `read`, then `ATLASSIAN_ACCESS` was set to
`write`). Call `begin_authorization` and sign in again; the consent page then asks
for the write permissions.

**A call answers with an error from Atlassian.** The text is Atlassian's, passed
on unchanged. Common causes: the signed-in person cannot see that issue or page, a
`cloudId` that is not one of the grant's sites, a missing permission (see above),
or an organisation admin who blocks this client or external users.

**Atlassian says you are over a limit.** Wait, then retry with fewer calls. This
server adds no limit of its own and does not retry a call.

**`authorization`: "no sign-in is open" or "closed"**. The address was used
already, or the sign-in is more than ten minutes old. Call `begin_authorization`
for a new link.

**`authorization`: "another sign-in"**. The address belongs to a link that a later
`begin_authorization` replaced. Use the newest link.

**`authorization`: "no refresh token"**. Atlassian granted access but sent no
refresh token, so the grant would end within hours and was not stored. Make sure
the sign-in asks for `offline_access` (the default does, or set `ATLASSIAN_SCOPE`).

**`discovery`**. The sign-in documents were not found or are not what this server
expects: `ATLASSIAN_MCP_URL` is wrong, Atlassian cannot be reached, a sign-in
endpoint is not on an origin this server allows, or Atlassian changed its
sign-in. The message names the address.

**`unreachable`** and **`upstream`**. Atlassian or its sign-in service did not
answer, or answered with a failure of its own. Retry; call `health` if it keeps
happening.

## How it works

**Discovery.** The server does not know where Atlassian signs people in. It sends
a request without a token to `ATLASSIAN_MCP_URL`, reads the 401's
`WWW-Authenticate: Bearer resource_metadata=...` (RFC 9728), reads that document
for the authorization server, then the server's own metadata (RFC 8414) for the
authorize, token and registration endpoints. Each document must name what was
asked about (the resource, the issuer), and every endpoint must be https and on
`https://mcp.atlassian.com` or `https://auth.atlassian.com`, so a tampered
document cannot send your code or tokens elsewhere. The pieces are generic and
live in the shared toolkit (`oauthDiscovery.ts`, `rotatingGrant.ts`).

**Registration and PKCE.** It registers a public client by dynamic client
registration (RFC 7591: no secret, the authorization-code and refresh-token
grants, a loopback redirect address and the MCP server as `resource`), stores the
client id, and signs in with the authorization-code flow and PKCE (S256). Every
authorize link and every token request names the MCP server as the `resource`. The
verifier and the state wait in the state directory between the two calls, so a
restart in between loses nothing.

**Permissions.** The sign-in asks for `read:me read:account email offline_access`,
then for Jira and Confluence `read:jira:agent-interface`,
`search:jira:agent-interface`, `read:confluence:agent-interface`,
`search:confluence:agent-interface` and `search:rovo:agent-interface`. With
`ATLASSIAN_ACCESS=write` it adds `write:jira:agent-interface` and
`write:confluence:agent-interface`. It never asks for a delete or manage
permission, whatever Atlassian's metadata lists. `health` compares the grant's
permissions with what the access needs.

**Rotating refresh tokens.** A refresh, like a code exchange, is sent once and
never resent: a resend after a lost answer would present a token Atlassian already
rotated. Refreshing is one exchange at a time, in this process and across
processes (a lock in the state directory). The new access and refresh tokens are
written, atomically, before the access token is used; a write that fails fails the
refresh, and a crash after it loses nothing. An access token lives eight hours. A
call whose token Atlassian refuses before its stated expiry refreshes once and
retries once. No request follows a redirect, so a token or a code is sent only
where it was meant to go.

**Forwarding.** Each call opens a short connection to Atlassian's MCP server
(Streamable HTTP) with the access token and closes it after. The answer is returned
with the content Atlassian gave, unchanged, including a result Atlassian marks as
an error. This server builds its tools per request, so it lists each of Atlassian's
tools with the description and input fields Atlassian last published, kept in
`tools.json` in the state directory.

**State.** In `ATLASSIAN_STATE_DIR`, each file written whole at mode 0600:
`grant.json` (the tokens), `client.json` (the registered client and the endpoints it
signs in at), `candidate.json` (a new client registration, kept apart until its
sign-in completes), `pending.json` (the sign-in in progress) and `tools.json`
(Atlassian's last tool list).

## Limitations

- One Atlassian account per server, and the grant covers the site or sites the
  person picked on the consent page. For a second account, run a second copy with
  its own state directory.
- The access is chosen when the server starts: `read` or `write`, for every client
  of this server alike. A client that must only read can be kept to it with
  `MCP_CLIENT_MAX_ACCESS` even when the server runs in `write`.
- It forwards Atlassian's tools; it adds none, and offers none that can delete.
  What Atlassian lets the account read or change, and how often, is Atlassian's to
  decide.
- A new Atlassian tool needs a code change before anyone can call it (see
  [Tools](#tools)).
- The sign-in needs a person with a browser, once, and again if the grant is
  revoked, ends, or the access goes from `read` to `write`. Atlassian's MCP server
  also accepts API tokens for some deployments, which this server does not use.
- Atlassian Cloud only: Atlassian's hosted MCP server does not serve Jira or
  Confluence Server or Data Center.
- Atlassian's MCP server is Atlassian's: if it changes how it signs people in or
  what its tools take, this server follows after an update.

## Other servers for Atlassian

Searched on 2026-12-16 (Atlassian's developer documentation and a web search):
Atlassian's own hosted server, `https://mcp.atlassian.com/v2/mcp`, is official,
uses OAuth with a browser sign-in and also documents API-token sign-in for some
setups. This server bridges it rather than replacing it, and uses it as the one
source of truth. Use it directly when your client can sign in and you want your
own account in it. Community servers for Jira and Confluence also exist, some of
them reading the REST APIs with an API token or a personal access token (the only
route for Server and Data Center); check the MCP registry or GitHub for ones that
suit you.

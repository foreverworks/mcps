# Atlassian (Jira and Confluence)

Read Jira and Confluence from clients that cannot sign in to Atlassian; writing is opt in.

Free and open source, from [Forever Works](https://foreverworks.github.io/mcps/). It runs on your own computer, in Claude Code or Cursor, and [its documentation](https://foreverworks.github.io/mcps/servers/atlassian/) walks you through setup, every tool, and what to do when something goes wrong.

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

## What it can change

It has 14 tools. Some of them write, and its documentation says what each one changes; none moves money.

## Install

In Claude Code 2.1.275 or newer:

```
/plugin install foreverworks-atlassian --marketplace foreverworks/mcps
```

This adds the repository's marketplace, `foreverworks-mcps`, and installs the plugin from it. In an older Claude Code, run `/plugin marketplace add foreverworks/mcps`, then `/plugin install foreverworks-atlassian@foreverworks-mcps`.

## Settings

Claude Code asks for these settings when you enable the plugin; in Cursor, they are set in the dashboard under Plugins, Configure. The Configuration section of [its documentation](https://foreverworks.github.io/mcps/servers/atlassian/#configuration) says how to get each one. Leave an optional one empty and the server uses its default.

| Setting | Required | What it is |
|---|---|---|
| Access (`ATLASSIAN_ACCESS`) | no | read (the default) only reads Jira and Confluence; write also creates and changes issues, pages and comments. |
| Redirect address (`ATLASSIAN_REDIRECT_URI`) | no | Where the browser lands after you sign in to Atlassian; it need not be reachable. Defaults to a loopback address. |

## How it runs

The plugin starts the server on your computer with `npx -y @foreverworks/mcp-atlassian@0.1.0`: the published npm package, at the exact version this plugin was made for, on Node 22.19 or newer.
The server sends requests only to the services its documentation names, from your computer, with the credentials you set above, so each service's own privacy policy covers what it receives.
Forever Works receives nothing: the server sends no telemetry and needs no account with us. The [privacy page](https://foreverworks.github.io/mcps/privacy/) says more.

## More

- [Documentation](https://foreverworks.github.io/mcps/servers/atlassian/): setup, every tool, troubleshooting and limitations.
- [The server's README and source on GitHub](https://github.com/foreverworks/mcps/blob/main/servers/atlassian/README.md).
- [Report a problem](https://github.com/foreverworks/mcps/issues).
- License: MIT, in [LICENSE](LICENSE).

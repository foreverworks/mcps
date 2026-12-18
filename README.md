# mcps

**MCP servers that let an AI assistant do a company's everyday work.** Most are
for services people use anywhere, such as Google Workspace, Notion, Bitwarden,
Porkbun, Expo, the app stores and European banks; a second line is for
companies in Romania, to file with ANAF, follow the trade register, invoice
through Oblio and read the National Bank's rates.

Each server connects an MCP client, such as Claude Code, Claude Desktop, VS Code
or Cursor, to one service. They are built on one toolkit, so every tool says
what it can change: `read` (it changes nothing), `write` (it changes something
in your account) or `money` (it moves money, makes or unmakes a legal or fiscal
document, or commits you in a comparable way, such as a bank consent). Your
client asks you before each `money` call.

<!-- servers:begin -->
[foreverworks.github.io/mcps](https://foreverworks.github.io/mcps/) presents the servers by who they are for, each with its documentation.

Under each server's name: how settled it is, then how many tools it has and the most they can do. **Stable**: in daily use, and its tools keep their shape. **Beta**: in use, and new or still growing, or reading web pages its service may change. **Experimental**: rests on an interface its owner may change without notice, or covers part of the service.

## For companies in Romania

The paperwork a company in Romania, and the people who run it, do online: e-invoices and declarations with ANAF, filings at the trade register, invoicing, and the National Bank's exchange rates. Each README ends with the other servers we found for that service, and what this one adds.

| Server | What it does |
|---|---|
| [<img src="servers/anaf-efactura/icons/icon.svg" width="20" height="20" alt=""> ANAF e-Factura](servers/anaf-efactura)<br><sub>Stable<br>20 tools, including **money**</sub> | Read, check and file a Romanian company's e-invoices and e-Transport declarations with ANAF. |
| [<img src="servers/anaf-spv/icons/icon.svg" width="20" height="20" alt=""> ANAF SPV](servers/anaf-spv)<br><sub>Beta<br>16 tools, including **money**</sub> | Download what ANAF posts to your SPV inbox, request documents, and validate or file declarations. |
| [<img src="servers/bnr/icons/icon.svg" width="20" height="20" alt=""> BNR exchange rates](servers/bnr)<br><sub>Stable<br>5 tools, read-only</sub> | Look up the National Bank of Romania's rate for any day, and convert amounts to and from RON. |
| [<img src="servers/bucharest-transit/icons/icon.svg" width="20" height="20" alt=""> Bucharest transit](servers/bucharest-transit)<br><sub>Beta<br>7 tools, read-only</sub> | Plan Bucharest metro, bus and tram journeys with real departures, transfers, exits and fares. |
| [<img src="servers/esanatateamea/icons/icon.svg" width="20" height="20" alt=""> eSănătateaMea](servers/esanatateamea)<br><sub>Experimental<br>13 tools, read and write</sub> | Read your Romanian health records: insurance, prescriptions, paid care, documents and appointments. |
| [<img src="servers/etoll/icons/icon.svg" width="20" height="20" alt=""> eToll (rovinietă)](servers/etoll)<br><sub>Experimental<br>15 tools, including **money**</sub> | Check your cars' rovinietă on eToll, read its invoices, and buy a vignette you pay by card yourself. |
| [<img src="servers/legislatie/icons/icon.svg" width="20" height="20" alt=""> Romanian legislation](servers/legislatie)<br><sub>Beta<br>9 tools, read-only</sub> | Read Romanian laws and codes as in force today or on any earlier date, article by article. |
| [<img src="servers/oblio/icons/icon.svg" width="20" height="20" alt=""> Oblio](servers/oblio)<br><sub>Stable<br>17 tools, including **money**</sub> | Issue and track a Romanian company's invoices on Oblio, with totals computed as ANAF checks them. |
| [<img src="servers/onrc/icons/icon.svg" width="20" height="20" alt=""> ONRC trade register](servers/onrc)<br><sub>Beta<br>11 tools, read and write</sub> | Know what Romania's trade register asks for before you file, then follow your filings. |
| [<img src="servers/romania-companies/icons/icon.svg" width="20" height="20" alt=""> Romanian companies](servers/romania-companies)<br><sub>Beta<br>7 tools, read-only</sub> | Look up Romanian companies, the people who run them and every balance sheet since 2008. |
| [<img src="servers/romania-trains/icons/icon.svg" width="20" height="20" alt=""> Romanian trains](servers/romania-trains)<br><sub>Beta<br>7 tools, read-only</sub> | Find Romanian passenger trains of every operator, plan journeys with changes, and see live delays. |

## For everyone

Servers for services people use anywhere. We built each one because the servers we found did less, or there were none; each README's last section names them and says what this one adds.

| Server | What it does |
|---|---|
| [<img src="servers/app-stores/icons/icon.svg" width="20" height="20" alt=""> App Store and Google Play](servers/app-stores)<br><sub>Beta<br>7 tools, read and write</sub> | Read and answer App Store and Google Play reviews, and see TestFlight feedback and crash logs. |
| [<img src="servers/atlassian/icons/icon.svg" width="20" height="20" alt=""> Atlassian (Jira and Confluence)](servers/atlassian)<br><sub>Beta<br>14 tools, read and write</sub> | Read Jira and Confluence from clients that cannot sign in to Atlassian; writing is opt in. |
| [<img src="servers/bitwarden/icons/icon.svg" width="20" height="20" alt=""> Bitwarden](servers/bitwarden)<br><sub>Stable<br>18 tools, read and write</sub> | Give your assistant its own Bitwarden vault for logins, passwords, 2FA codes and passkeys. |
| [<img src="servers/eas/icons/icon.svg" width="20" height="20" alt=""> Expo Application Services](servers/eas)<br><sub>Beta<br>23 tools, including **money**</sub> | Find out why an Expo build, workflow run or store submission failed, and roll out updates. |
| [<img src="servers/ecb/icons/icon.svg" width="20" height="20" alt=""> ECB exchange rates](servers/ecb)<br><sub>Beta<br>4 tools, read-only</sub> | Look up the European Central Bank's euro rate for any day, and convert between any two currencies. |
| [<img src="servers/enable-banking/icons/icon.svg" width="20" height="20" alt=""> Enable Banking](servers/enable-banking)<br><sub>Stable<br>10 tools, including **money**</sub> | Read, search and export statements and balances from banks across Europe, without moving money. |
| [<img src="servers/google/icons/icon.svg" width="20" height="20" alt=""> Google Workspace](servers/google)<br><sub>Stable<br>121 tools, read and write</sub> | Search and work in Gmail, Calendar, Drive, Docs, Sheets and Slides across several Google accounts. |
| [<img src="servers/granola/icons/icon.svg" width="20" height="20" alt=""> Granola](servers/granola)<br><sub>Beta<br>15 tools, read and write</sub> | Read your Granola meetings, notes and transcripts from clients that cannot sign in to Granola. |
| [<img src="servers/home-assistant/icons/icon.svg" width="20" height="20" alt=""> Home Assistant](servers/home-assistant)<br><sub>Beta<br>10 tools, read and write</sub> | Read your Home Assistant's states, areas and history, and run its actions, approving locks first. |
| [<img src="servers/mobbin/icons/icon.svg" width="20" height="20" alt=""> Mobbin](servers/mobbin)<br><sub>Beta<br>7 tools, read and write</sub> | Search Mobbin's library of app screens and flows from clients that cannot sign in to Mobbin. |
| [<img src="servers/notion/icons/icon.svg" width="20" height="20" alt=""> Notion](servers/notion)<br><sub>Stable<br>27 tools, read and write</sub> | Search, read and write your Notion workspaces, with pages as Markdown and typed database queries. |
| [<img src="servers/porkbun/icons/icon.svg" width="20" height="20" alt=""> Porkbun](servers/porkbun)<br><sub>Beta<br>113 tools, including **money**</sub> | Register domains and manage DNS, hosting and mail at Porkbun, with every purchase confirmed first. |
| [<img src="servers/trademarks/icons/icon.svg" width="20" height="20" alt=""> Trademark search](servers/trademarks)<br><sub>Beta<br>6 tools, read-only</sub> | Check whether a name is already a registered or pending trademark in the US or the EU. |
| [<img src="servers/typesafe/icons/icon.svg" width="20" height="20" alt=""> TypeSafe](servers/typesafe)<br><sub>Beta<br>3 tools, read-only</sub> | Get calibrated yes or no answers, choices and scores from TypeSafe's Jev, for one item or 1000 rows. |

## Extras

These run from a clone of this repository and are not published to npm, the MCP Registry or as desktop bundles. Each README has the install steps and what the server needs.

| Server | What it does |
|---|---|
| [<img src="servers/airbnb/icons/icon.svg" width="20" height="20" alt=""> Airbnb stays](servers/airbnb)<br><sub>Experimental<br>3 tools, read-only</sub> | Search Airbnb stays and read a listing in full, house rules and amenities included. |
| [<img src="servers/bolt-food/icons/icon.svg" width="20" height="20" alt=""> Bolt Food receipts](servers/bolt-food)<br><sub>Experimental<br>8 tools, read-only</sub> | Read your Bolt Food orders as itemised receipts matched to card charges, through an unofficial API. |
| [<img src="servers/devices/icons/icon.svg" width="20" height="20" alt=""> Device broker](servers/devices)<br><sub>Experimental<br>16 tools, read and write</sub> | Share your own Android emulators, iOS simulators and desktops between AI agents, in fair turns. |
| [<img src="servers/glovo/icons/icon.svg" width="20" height="20" alt=""> Glovo receipts](servers/glovo)<br><sub>Experimental<br>8 tools, read-only</sub> | Read your Glovo orders as itemised receipts matched to card charges, through an unofficial API. |
| [<img src="servers/notes/icons/icon.svg" width="20" height="20" alt=""> Notes](servers/notes)<br><sub>Beta<br>11 tools, read and write</sub> | Share markdown notes between assistants, with versions, links, per-client rights and folder sync. |
| [<img src="servers/printer/icons/icon.svg" width="20" height="20" alt=""> Printer and scanner](servers/printer)<br><sub>Experimental<br>10 tools, read and write</sub> | Print, scan and check paper and toner on a network printer, with greys corrected for that printer. |
| [<img src="servers/rag/icons/icon.svg" width="20" height="20" alt=""> Local RAG](servers/rag)<br><sub>Beta<br>15 tools, read and write</sub> | Index your PDFs, scans and documents locally, and search them with hybrid retrieval and a reranker. |
| [<img src="servers/smart-home/icons/icon.svg" width="20" height="20" alt=""> Smart home](servers/smart-home)<br><sub>Experimental<br>7 tools, read and write</sub> | Press the buttons of a TV, heater or fan remote by name through a BroadLink IR blaster. |

## Shared packages

| Package | What it is |
|---|---|
| [mcp-kit](packages/mcp-kit) | Stdio and HTTP transports with per-client tokens, a guard that classifies, audits and can confirm every tool call, an HTTP and OAuth stack, exact decimals, and byte-exact file inputs |
| [mcp-relay](packages/mcp-relay)<br><sub>Not published: a program to run from a clone or the container image</sub> | A local address and token for its clients, and the files its tools take from an inbox folder or hand back to an outbox folder, carried with each call |
| [oauth-testbed](packages/oauth-testbed)<br><sub>Not published: a program to run from a clone or the container image</sub> | A throwaway authorization server with one user, and a whoami server that shows who a token says is calling |
| [receipts](packages/receipts)<br><sub>Not published: only extras use it</sub> | Itemised receipts, the join from a bank card charge to the order it paid, item search and CSV exports |
<!-- servers:end -->

## Quick start

You need Node 22.19 or newer and an MCP client. The trademark search needs no
account and no key for US marks, which makes it a good first server:

```bash
git clone https://github.com/foreverworks/mcps.git && cd mcps
npm ci && npm run build
claude mcp add trademarks -- node "$PWD/servers/trademarks/dist/index.js"
```

Then ask your assistant: *"Is Turnip already a registered trademark in the US
for software?"*

Every server's README has its install buttons, the commands for Claude Code and
for clients configured with JSON, and the credentials it needs, step by step. A
server starts and lists its tools before you configure anything; a tool that
needs a credential you have not given answers with an error naming the variable
to set. To run one copy that several clients share over HTTP, see
[docs/deploying.md](docs/deploying.md).

## What every server does the same way

- **Each tool says what it can change.** Its class reaches your client in the
  standard annotations (`readOnlyHint`, `destructiveHint`), so a client can
  ask before a write. A server will not start with a tool left unclassified.
- **Money waits for you.** A `money` tool asks your client to confirm every
  call; Claude Code does, whatever its permission mode. A deployment can
  instead have the server ask you itself, in one line naming the amount, the
  counterparty and the document ([how](docs/security.md#money-and-confirmation)).
- **A deployment can set a ceiling.** `MCP_MAX_ACCESS=read` turns a server
  into a read-only one, and a lower ceiling can be set per client.
- **Your data is not retyped.** Files go in by path, never as text a model
  copies; amounts are exact decimal strings, never floating point; an unknown
  argument is refused by name; results report the SHA-256 of what was stored
  or sent.
- **Every call leaves one audit line**, without its arguments, its result or
  any token.
- **It runs where you run it**: over stdio, started by your client, or as one
  copy on loopback over Streamable HTTP, with a bearer token per client.
- **Tests never touch a real account.** Every outside dependency is a port with
  a fake, and the test environment has no credentials and no network.

## Status

The servers are used every day by the people who wrote them. The servers for
Romania and for everyone are published on npm and listed in the official MCP
Registry, so `npx` runs each of them without a clone. A server that is new on
`main` can be one release ahead: until its first release, its `npx` command
finds nothing and you build it from source as above. The [extras](#extras) are
never published: build them from source as above.

## Documentation

- [Configuration](docs/configuration.md): the variables every server shares,
  and the conventions for the rest.
- [Deploying](docs/deploying.md): client configuration, the HTTP transport,
  and running a server as a systemd service, in a container, or on another
  machine with its files (the [relay](packages/mcp-relay)).
- [Security](docs/security.md): the threat model, the guard every call passes,
  money and confirmation, files in and out.
- [Authentication](docs/auth.md): how clients, servers and the services behind
  them authenticate, and which options a deployment has.
- [Architecture](docs/architecture.md): how a server and the toolkit are built.
- [Roadmap](docs/feature-plan.md): what may come next, what we chose not to
  build and why, and how to ask for something.
- [Releasing](docs/releasing.md): how packages reach npm and the MCP Registry,
  and the [plugins](plugins) made from them for Claude Code and Cursor.
- [Privacy](https://foreverworks.github.io/mcps/privacy/): what the servers do
  with your data.

## Listed on Glama

Glama, a directory of MCP servers, lists this repository as one entry. Its
badge shows the score Glama gives it and links to the listing.

[![foreverworks/mcps MCP server](https://glama.ai/mcp/servers/foreverworks/mcps/badges/score.svg)](https://glama.ai/mcp/servers/foreverworks/mcps)

## Contributing

Fixes, new tools and new servers are welcome. [CONTRIBUTING.md](CONTRIBUTING.md)
has the setup, the house style and the README template, and `npm run check` is
the bar for a change. To report a vulnerability, please follow
[SECURITY.md](SECURITY.md) rather than opening a public issue.

## License

[MIT](LICENSE)

# <img src="icons/icon.svg" width="36" height="36" alt="Romanian legislation icon"> Romanian legislation MCP server

Read Romanian law from your AI assistant, the way a lawyer would: any act on
the Ministry of Justice's [Portal Legislativ](https://legislatie.just.ro) in
its consolidated form (the text with every amendment worked in), one article at
a time, with the divisions it sits in and the notes on how it was amended. Acts
written in numbered points, such as the Normele metodologice of the Codul
fiscal, are read point by point (or by the article of the code a point applies),
annexes a page at a time, and a whole act can be exported for an index. Ask
for the act as it is in force today, or as it was in force on an earlier day,
because every earlier consolidation the portal keeps can be read by date. The
codes (Codul fiscal, Codul civil and the others) are known by name; any other
act is found by its title, text, number or year. Every tool only reads; nothing
here writes, and no tool is `money`.

**You need** nothing: no account and no key. The server reads the portal's
public pages and its search service. The portal refuses some networks (on
2026-12-11 it dropped every connection from GitHub's hosted runners in the US),
so a server that runs on one of them cannot read it; `health` tells you at
once, and `LEGISLATIE_PORTAL_URL` can put a proxy on an accepted network in
front of it. Only the text published in Monitorul Oficial is
authentic: the consolidated text is the portal's own working copy, and every
answer says so.

## Use it hosted

Nothing to install: a smaller version of this server is also hosted for anyone,
free, with no account and no key, at

```
https://mcp.foreverworks.com/legislatie
```

- **In Claude**: Settings, Connectors, Add custom connector. Give it a name,
  paste the address and add it.
- **In Claude Code**: `claude mcp add --transport http legislatie https://mcp.foreverworks.com/legislatie`.
- **In other clients** that take a remote MCP server: add the address as a
  Streamable HTTP server, with no authentication.

**What it holds.** The codes (fiscal, fiscal procedure, civil, civil procedure,
criminal, criminal procedure, labour, administrative, customs, insolvency), the
Constitution, the Normele metodologice of the Codul fiscal, and the acts a
company and its accountant work with: the company, trade register and PFA laws,
the accounting regulations, RO e-Factura, RO e-Transport, SAF-T, and the orders
behind the common tax forms. `codes` lists every one, with its date. Ask for an act
it does not hold and it says so and gives you the portal's page; to read any
act on the portal, install the server below.

**How new it is.** It answers from a copy of the portal, not from the portal
itself. The copy is compared with the portal every night, and each answer says
when that last happened (`checked_at`). It reads earlier consolidations too,
back to the oldest one the copy has. Where the copy lacks something, a
consolidation it skipped or a passage it did not keep, the answer's note says
what is missing and where to read it. As everywhere, only the text published in
Monitorul Oficial is authentic.

The copy is public: the dataset
[foreverworks/surse-oficiale-ro](https://huggingface.co/datasets/foreverworks/surse-oficiale-ro),
which you can also download and search yourself.

The hosted server has the tools below, by the same names: `health`, `codes`, `search_acts`, `act_outline`, `read_articles`, `read_points`, `read_annex`, `search_in_act` and `export_act`. There, `codes` lists every act held, `search_acts` searches the titles of those acts, an act can also be named by its number ("OUG 44/2008"), and there is no `fresh`.

Three things to ask it there:

- "What does article 291 of the Codul fiscal say today, and what did it say on 1 January 2023?"
- "Which articles of Legea 31/1990 talk about dividends?"
- "What does OUG 44/2008 say a PFA may do, and how current is that text?"

The hosted server is rate-limited for each caller, so it suits a person working
with an assistant, not bulk lookups: a call over the limit is refused with a 429
and the seconds to wait. What it sends where, and the rules it is used under, are on the
[privacy](https://foreverworks.github.io/mcps/privacy/) and
[terms](https://foreverworks.github.io/mcps/terms/) pages; for a problem, see
[support](https://foreverworks.github.io/mcps/support/). To install it
yourself, read on.

## What you can ask

- "What does article 291 of the Codul fiscal say, and how was it amended?"
- "Show me article 291 of the Codul fiscal as it read on 1 January 2023."
- "Which articles of the Codul civil talk about prescripția extinctivă?"
- "Give me the outline of the Codul fiscal: its titles, and where each starts."
- "Find Law 227/2015 and tell me which versions of it the portal has."
- "Search the laws on personal data protection and read the first article of the main one."
- "What do the Normele metodologice say about art. 25 of the Codul fiscal?" (points 13 and the others that apply it)
- "Read point 13 of title II of the norms, and annex 6 to them."
- "Export the whole Codul fiscal, article by article, so I can index it."

## Install

<!-- install:begin -->
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Server-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect/mcp/install?name=legislatie&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40foreverworks%2Fmcp-legislatie%22%5D%7D) [![Install in Cursor](https://img.shields.io/badge/Cursor-Install_Server-000000?style=flat-square&logo=cursor&logoColor=white)](https://cursor.com/install-mcp?name=legislatie&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBmb3JldmVyd29ya3MvbWNwLWxlZ2lzbGF0aWUiXX0%3D) [![Download for Claude Desktop](https://img.shields.io/badge/Claude_Desktop-Download_Bundle-D97757?style=flat-square&logo=claude&logoColor=white)](https://github.com/foreverworks/mcps/releases/latest/download/mcp-legislatie.mcpb)

With Claude Code:

```bash
claude mcp add legislatie -- npx -y @foreverworks/mcp-legislatie
```

Claude Desktop (Settings, Developer, Edit Config) and most other clients read the same command as JSON:

```json
{
  "mcpServers": {
    "legislatie": {
      "command": "npx",
      "args": ["-y", "@foreverworks/mcp-legislatie"]
    }
  }
}
```

Each runs the published package on Node 22.19 or newer. It needs no settings.

### From a clone

```bash
git clone https://github.com/foreverworks/mcps.git && cd mcps
npm ci && npm run build
claude mcp add legislatie -- node "$PWD/servers/legislatie/dist/index.js"
```

In a JSON configuration, the command is `node` and its one argument the full path of `servers/legislatie/dist/index.js`. To share one running copy between several clients over HTTP, see [docs/deploying.md](../../docs/deploying.md).
<!-- install:end -->

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `LEGISLATIE_FRESH_HOURS` | no | How long a page read from the portal is served from memory before it is fetched again, in hours (above 0, up to 720). Default 6. A call can ask for a fresh read with `fresh`. |
| `LEGISLATIE_KEEP` | no | How many parsed pages are kept in memory at once, 1 to 50. Default 6. A code's page is several MB, so a server with little memory keeps fewer. |
| `LEGISLATIE_PORTAL_URL` | no | Where to reach the portal, when the host cannot reach it directly: an https address of an egress proxy that forwards the portal's own paths (`/Public/DetaliiDocument/<id>`, `/apiws/FreeWebService.svc/SOAP`). Default `https://legislatie.just.ro`. Answers still link to the portal itself. |
| `LEGISLATIE_PORTAL_TOKEN` | no | Sent as `Authorization: Bearer <token>` with every request, for a proxy that asks for one. |

A value the server cannot use stops it at start and names the variable. Dates
are the portal's calendar dates, with no time zone. The shared variables every
server here reads (HTTP transport, limits) are in
[docs/configuration.md](../../docs/configuration.md).

## First run

1. Call `health`. A good answer says the portal's search service answers and how
   long it took. If it says it did not answer, read Troubleshooting below.
2. Call `codes` to see the codes known by name, then `act_outline` on one of
   them to see how it is divided and which consolidations the portal has.
3. Read what you need with `read_articles` (`read_points` for an act written
   in numbered points, `read_annex` for an annex), and find articles by subject
   with `search_in_act`. For an act that is not a code, find its document id with
   `search_acts` first.

## Tools

Every tool reads. An act is named in `act` by a code's key or name from `codes`
(`cod-fiscal`), by the portal's document id (`171282`), or by a link to its page
on legislatie.just.ro. `as_of` (a day, YYYY-MM-DD) reads the consolidation that
was in force on that day instead of the latest; `fresh` fetches the page again
instead of using the copy kept for a few hours.

| Tool | Access | What it does |
|---|---|---|
| `health` | read | Whether the portal's search service answers, and how long it took. Says when the host cannot reach the portal. |
| `codes` | read | The codes known by name: key, name, act, document id and page. Reads nothing from the portal. |
| `search_acts` | read | Acts by words of the title, words of the text, number or year, with an optional type filter, a page at a time (the portal answers at most 10 acts a page). |
| `act_outline` | read | An act's shape: its divisions with their article ranges, or point ranges in an act written in points (cut when long), article and point counts, first and last article, the start of its preamble, its annexes with their numbers and sizes, and its newest 30 consolidations with the total. |
| `read_articles` | read | Articles by number and range (`38-39, 582, 6^1`), at most 25 articles and 60,000 characters of text and notes a call, each with heading, path, text and amendment notes; optionally the neighbours of each. Lists missing numbers and says what to ask next when it stops short. |
| `read_points` | read | The numbered points of an act written in points (the Normele metodologice of the Codul fiscal, a court's decision) and the text between them: by division and number (`Titlul II`, `13-18`), every point of a division, positions (`#12`), or the points whose opening words apply an article (`25`). At most 50 points and 60,000 characters of text and notes a call, each with its path, the provision it applies, text and notes; says what to ask next when it stops short. |
| `read_annex` | read | One annex by its number in `act_outline`, its label (`Anexa nr. 1`, with a division when several titles have one) or `preamble`, as plain text with its tables as Markdown tables; 60,000 characters a call, with the offset of the next page. |
| `search_in_act` | read | The places in one act that hold every word of a query, best first, with an excerpt around the best match: articles, points and passages of an act written in points, and annex text (each hit names the tool and the position that read it); 10 by default, 25 at most. |
| `export_act` | read | A whole act a page at a time, for keeping a copy (a search index, a mirror): preamble, articles, points and annexes in order with their paths and notes, at most 200 parts and 100,000 characters a page, a part longer than a page in pieces, and a cursor that refuses to go on if the portal publishes a new consolidation mid-export. |

Every answer about an act's text carries `doc_id`, `title`, `url` (the page
read), `form` (`consolidated` or `basic`), `consolidated_on`, `fetched_at`, and
a reminder that only Monitorul Oficial's text is authentic. On the hosted server
`checked_at`, when its copy was last compared with the portal, stands in place of
`fetched_at`, and a text whose form the copy did not record has `form`
`unrecorded` and `dated_on`, the day the copy files it under, in place of
`consolidated_on`: that day may be the act's own date, so `as_of` never gives
such a text, and the answer says so.

## Troubleshooting

**`health` answers an `api` error, or any tool says "the Portal Legislativ did
not answer".** The portal was down, or it refuses the network the server runs
on (it drops connections from some networks, GitHub's hosted runners in the
US among them). Try again in a few minutes; if it never answers, run the
server from a machine in Romania or elsewhere in the EU, or set
`LEGISLATIE_PORTAL_URL` to a proxy that runs on one.

**`not_found`: "... is earlier than every consolidation the portal lists".**
`as_of` is before the oldest consolidation. The error names that date and the
earliest consolidation's own document id and page, the oldest form the portal
serves; use `as_of` on that date or later. Without `as_of` a call reads the
newest consolidation, never the oldest.

**An answer says `truncated`.** A call carries at most 25 articles and 60,000
characters of text and notes. The answer's `next_articles` (or `next_points`) is what to ask for
next. An article or point marked `cut` is longer than a call carries on its own: the rest of it
comes from `export_act`, which pages a part of any length.

**An amendment from the last days is missing.** The portal consolidates after
the fact, so its newest form can be some weeks behind Monitorul Oficial. The
answer's `consolidated_on` says what the text is current to. `fresh: true`
fetches the page again, which helps only if the portal has published since.

**`not_found` for an article number.** Numbers are written as the act writes
them, with `^` for an inserted article (`6^1`) and its letter when it has one (`270^2a`). `act_outline` lists the first
and last article and the ranges of each division. An act with no articles (the
Normele metodologice of the Codul fiscal) says so and what it is written in
instead: read its points with `read_points`.

**`input`: "point 1 is in 2 divisions".** The norms number their points again
in each title. Name the title in `division` (`Titlul II`).

**`drift`.** The portal's page or its search service no longer looks the way
this server expects. Open an issue with the act you were reading.

## How it works

**The portal.** An act's page on the Portal Legislativ lists its consolidations.
The page of a code's base document id always serves its latest consolidation;
each earlier one has a document id of its own. `as_of` finds the newest
consolidation dated on or before the day in that list and reads its page, so a
day between two consolidation dates reads the earlier one. A day before the
first one is refused. The search tools use the portal's SOAP search service,
which returns at most 10 acts a page.

**Parsing and limits.** A page is parsed once into an outline, plain-text
articles, the points and text outside them, and annexes, kept for six hours (`LEGISLATIE_FRESH_HOURS`) and only a few at a time
(`LEGISLATIE_KEEP`), because a code's page is several MB. Concurrent reads of
one page share one fetch. An id the portal does not have is remembered as
missing for ten minutes (finding out costs about 11 seconds); `fresh: true` asks
again and fails when the portal does not answer. An answer is bounded (25
articles or 50 points, 60,000 characters of text and notes, 200 divisions, 30
consolidations, 50 annexes), so a large act never fills a
conversation, and each cut says what to ask for next.

**The hosted copy.** The hosted server never asks the portal anything. Each
night a job packs the public dataset into one file, `scripts/build-data.ts`, and
the Worker (`src/worker.ts`) reads from it only the act you ask for. The job
checks every text against its SHA-256, then reads every consolidation of every
act back and compares it with the dataset; if one text is missing or differs,
nothing is published and the copy from the night before stays.

**The authentic text.** Romanian law is authentic only as published in
Monitorul Oficial. The portal's consolidated form is a convenience made by the
Legislative Council's editors: this server shows what the portal shows, with
its date, and never presents it as more.

## Limitations

- Romanian national legislation as the portal publishes it. No EU law, case law
  or local acts the portal does not carry.
- A consolidation is dated by the portal, not by the day each amendment came
  into force; between two consolidation dates the earlier one is read.
- `search_in_act` finds the articles, points and annex passages that hold
  every word of the query, ignoring case and diacritics and forgiving the
  endings of Romanian ("cota" finds "cotele"). It ranks by the rarity of the
  words in the act, how close they stand and whether the heading holds them,
  not by meaning. An annex is searched about 3,000 characters at a time, so
  every word must stand in one such stretch, and each annex shows once in the
  hits. On a general query the annexes of a large act (the norms have 62) can
  take many of the places: name the subject more precisely, or raise `limit`. When nothing holds every word of a query of three
  words or more, it returns the places that hold most of them and says
  `partial`.
- The provision a point applies (`applies_to`) is read from the point's opening
  words; a point that does not open by naming an article has none, and
  `read_points` with `article` does not find it.
- `search_acts` is the portal's own search: at most 10 acts a page, and the type
  and year filters apply to the page the portal returned, so they can leave a
  page short (go by `maybe_more`, not by `count`). The portal takes the year as
  a starting year and also returns later ones; the server drops the acts dated
  in other years and says how many.
- An act the portal never consolidated has only its text as published.
- The portal refuses some networks, and the server cannot reach it from them.

## Other servers for Romanian legislation

Searched on 2026-12-11 (GitHub, the MCP registry, npm and PyPI, and the
portal's own documentation). The Ministry of Justice publishes no MCP server of
its own. What was found, and why this one is still needed:

- [rboarescu/legislatie-ro-mcp](https://github.com/rboarescu/legislatie-ro-mcp)
  (MIT, Python, stdio, and a Cloudflare Worker). The closest in purpose, and its
  findings about the portal's SOAP service were the starting point for how this
  server reaches the portal: thank you. Read in its `server.py` on 2026-12-11:
  it fetches an act's consolidated page once and keeps the articles in SQLite
  with no expiry, so that text is never fetched again (only its search results
  expire, after a day); it has no test folder. It does bound its answers (an
  excerpt is capped at 2,500 characters and an article search at 15 articles).
- [matematicsolutions/ro-eli-mcp](https://github.com/matematicsolutions/ro-eli-mcp)
  (Apache-2.0, Python, stdio). Read in its source on 2026-12-11: `ro_get_text`
  returns the whole text of one act, as the portal's search carries it, in one
  answer with no size bound and no reading by article, and it neither lists the
  consolidations of an act nor chooses one by date. It has tests.
- `mirceabatranu/justitie-mcp` was found on 2026-12-11 and is no longer public.
- The HowToRomania hosted connector is hosted only, so it cannot be run on your
  own machine or inside your own network.
- [Ansvar-Systems/Romanian-law-mcp](https://github.com/Ansvar-Systems/Romanian-law-mcp)
  is archived (its last push was in July 2026). It is a static snapshot of the
  law aimed at cybersecurity compliance, not the portal's current text.
- [legalize-dev/legalize-ro](https://github.com/legalize-dev/legalize-ro) keeps
  Romanian laws as Markdown in git, which is a good way to diff them; it was last
  updated in June 2026 and is not a server.

What this one adds: the portal's current consolidated text, article by article
with a bounded answer, every earlier consolidation by date, tests that run
without the network, and a copy of each page that refreshes after a few hours.

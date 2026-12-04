# <img src="icons/icon.svg" width="36" height="36" alt="Airbnb stays icon"> Airbnb stays MCP server

Plan a trip with your AI assistant on top of Airbnb: search stays by place,
dates, guests and price, compare what comes back, then read one listing the way
a guest reads its page before booking: the house rules, the cancellation
policy and the price for your dates, every amenity (and what is not offered),
the host, the rating per category, where it is and the description. It is read-only: nothing here books, messages a host or signs in,
and no tool is `money`.

**You need** nothing but Node: no Airbnb account, no API key, no cost. It
reads airbnb.com's public pages, one at a time and slowly, so it suits an
assistant planning a few trips, not a data pipeline.

> [!WARNING]
> Airbnb publishes no API for this. The server reads the data airbnb.com embeds
> in its own pages, and the two queries a listing page makes for its
> cancellation policy and price; any of it can change or stop working without
> notice. When it does, the `health` tool fails rather than answer empty
> fields. (The tests run on saved answers, so they cannot notice a change on
> airbnb.com.)
>
> **Search is off by default.** Airbnb's [robots.txt](https://www.airbnb.com/robots.txt)
> disallows search pages (`/s/`) for automated clients, and this server follows
> robots.txt for every request it makes. Single listings (`/rooms/<id>`) and
> their two queries are allowed and work out of the box. To run `search`, the
> operator sets `AIRBNB_IGNORE_ROBOTS=accept`.
>
> **Read Airbnb's terms before you run it.** Section 11.1 of Airbnb's
> [Terms of Service](https://www.airbnb.com/help/article/2908) (the version for
> users outside the EEA, the UK and Australia, last updated February 5, 2026)
> says: "Do not use bots, crawlers, scrapers, or other automated means to
> access or collect data or other content from or otherwise interact with the
> Airbnb Platform." That applies to every request this server makes, whatever
> robots.txt allows, and Airbnb may block the address or the account it
> associates with it. Turning on search adds pages robots.txt also asks
> automated clients to leave alone. Read the terms for your country and decide
> before you run it.

## What you can ask

- "Find a place in Lisbon for two adults from 8 to 10 January under 250 EUR in
  total, with a rating above 4.8."
- "Which of these are Guest favorites, and which offer free cancellation?"
- "Read listing 29990558 for those dates: what are the house rules and the quiet
  hours, and is there air conditioning?"
- "Until when can I cancel that one for a full refund, and what does the stay
  cost with the cleaning fee?"
- "Compare the amenities and the hosts of the top three results."
- "Is this listing in Alfama or just near it? Give me its coordinates."

## Install

<!-- install:begin -->
> [!NOTE]
> Airbnb stays is one of this repository's [extras](../../README.md#extras), which run from a clone and are not published to npm, the MCP Registry or as desktop bundles. Run it on Node 22.19 or newer.

With Claude Code:

```bash
git clone https://github.com/foreverworks/mcps.git && cd mcps
npm ci && npm run build
claude mcp add airbnb -- node "$PWD/servers/airbnb/dist/index.js"
```

Claude Desktop (Settings, Developer, Edit Config) and most other clients read the same command as JSON, with the full path of `servers/airbnb/dist/index.js` in your clone:

```json
{
  "mcpServers": {
    "airbnb": {
      "command": "node",
      "args": ["<path to the clone>/servers/airbnb/dist/index.js"]
    }
  }
}
```

It needs no settings. To share one running copy between several clients over HTTP, see [docs/deploying.md](../../docs/deploying.md).
<!-- install:end -->

## Configuration

Everything has a default; the server starts with an empty environment.

| Variable | Required | Meaning |
|---|---|---|
| `AIRBNB_IGNORE_ROBOTS` | no | `accept` lets `search` fetch the search pages Airbnb's robots.txt disallows, as the warning above describes. Any other value stops the server at start. Unset follows robots.txt. |
| `AIRBNB_CURRENCY` | no | ISO 4217 code prices are asked in when a call names none; default `USD`. |
| `AIRBNB_BASE_URL` | no | The Airbnb site to read, an `https://` Airbnb domain; default `https://www.airbnb.com`. Set a country domain (`https://www.airbnb.de`) when Airbnb redirects your network there (see Troubleshooting). |
| `AIRBNB_MIN_INTERVAL_MS` | no | The least time between two requests to Airbnb, in milliseconds, at least 1000; default 3000. |

The variables every server shares (HTTP transport, tokens, the egress
allowlist) are in [docs/configuration.md](../../docs/configuration.md); a
process limited by `MCP_EGRESS_ALLOW` must allow the Airbnb domain it reads.

## Tools

Every tool is **read**: it changes nothing.

| Tool | Access | What it does |
|---|---|---|
| `search` | read | One page of stays for a place (in words, a Google place id, or a map box), dates and guests, with price range, price basis (total or nightly) and kind of place: id, link, total price with its breakdown, rating and review count, coordinates, badges, rooms and Airbnb's pills. Refuses unless the operator set `AIRBNB_IGNORE_ROBOTS=accept`. |
| `listing` | read | One listing in full for the dates and guests given: title and kind, capacity and rooms, rating, review count and category ratings, host (Superhost, years, response rate), area and coordinates, description, highlights, amenities and what is not offered, house rules, safety and property notes, link; with dates, also the cancellation policy and the price for the stay with its breakdown. |
| `health` | read | What Airbnb's robots.txt allows today (and so whether `search` runs), one listing page parsed in full, and its cancellation policy query; fails when Airbnb's pages or queries are no longer in the shape the parser reads. |

## Troubleshooting

**`search` answers `robots`.** That is the default: see the warning at the top.
`health` says whether search is enabled and which robots.txt rule decides it.

**Everything answers `redirected`.** From some networks outside the US,
www.airbnb.com answers with a one-kilobyte page that moves the browser to a
country site (airbnb.co.uk, airbnb.de ...) instead of the page asked for. The
error names the domain: set `AIRBNB_BASE_URL` to it.

**`blocked`.** Airbnb answered 403, or kept answering 429 after three attempts
with backoff: it is refusing or slowing automated requests from this address.
Wait, and keep calls few; raising `AIRBNB_MIN_INTERVAL_MS` helps.

**`drift`.** The page arrived but the data is not where the parser expects it:
Airbnb changed its pages. `health` shows the same failure. The fix is in
`src/domain/search.ts` or `src/domain/listing.ts`, with a fresh fixture.

## How it works

### Where the data comes from

airbnb.com is a single-page app that ships the data each page is rendered from
as JSON, inside `<script id="data-deferred-state-0">`: the answers of the
GraphQL queries the page was built with (`StaysSearch` on a search page,
`StaysPdpSections` on a listing). The server fetches the page as HTML and reads
that JSON; it never scrapes the visible text. Prices are kept as exact decimal
text with Airbnb's own display text beside them, never as floating-point
numbers.

Two things a guest sees on a listing are not in its HTML: the cancellation
policy and the price for the dates. The browser loads them right after the
page, through two read-only GraphQL queries, `StaysPdpPoliciesQuery` and
`StaysPdpBookItQuery`. When `listing` is given dates, the server makes the same
two requests the page makes, with the web client key the page itself carries
(`api_config.key`, the same for every visitor; no account is involved). They
go through the same robots.txt check as pages, and robots.txt does not
disallow them today. (It does disallow the standalone pages
`/rooms/<id>/cancellation-policy` and `/rooms/<id>/house-rules`; the server
never opens those, but the queries carry the same content the listing page
shows.) Airbnb names these queries by the hash of their text, so
when it ships a new version the old hash stops answering: `listing` and
`health` then fail as `drift`, and the two hashes in `src/domain/queries.ts`
need updating from what airbnb.com's own pages send.

On a listing page, the section list most readers look at (`POLICIES_DEFAULT`,
`LOCATION_DEFAULT`, `DESCRIPTION_DEFAULT` ...) holds placeholders the browser
fills in later. The content itself is on the listing node and its
`pdpPresentation`: house rules, amenities, host, location, description. That
is why other readers return those sections empty, and why this one does not.

### Places and geocoding

A place in words goes to Airbnb's own search, which geocodes it the way its
search box does. A Google place id and a map box go to Airbnb as they are. No
third-party geocoder is called.

### Being a polite client

- Every request carries an honest User-Agent, `mcp-airbnb/<version>
  (+https://github.com/foreverworks/mcps; read-only trip planning)`. Airbnb
  serves its pages to it in full (checked 2026-12-03).
- robots.txt is read once a day and checked before every page: its own group
  for `mcp-airbnb` if Airbnb ever adds one, otherwise the rules for every
  crawler; the longest rule wins.
- One request at a time, at least `AIRBNB_MIN_INTERVAL_MS` apart (counted from
  when the last answer arrived), whatever the callers do. After a `blocked`
  answer the next request waits ten intervals.
- An answer that is not the page (a redirect stub, a page without data, a
  robots.txt that is not a robots file) is never kept: the next call asks
  again. A robots.txt that is missing (404 or 410) means no rules, as RFC 9309
  says.
- A search page is kept for ten minutes and a listing page for thirty, so the
  same question asked twice costs one request.
- 429 and 5xx answers are retried with backoff, three attempts in all.

### Code

`src/domain/page.ts` reads the embedded JSON and recognises the country
redirect; `search.ts` and `listing.ts` parse pages; `queries.ts` names the two
listing queries (operation, hash, variables) and `policies.ts` parses their
answers; `robots.ts` reads robots.txt; `src/infra/airbnb.ts` is the HTTP client
with its pacing and cache. The tests parse pages and query answers served on
2026-12-03 and 2026-12-04, trimmed to the fields read, in `test/fixtures/`. The host's name and every text written by the host or about
it (titles, description, highlights, house-rule notes) are replaced by invented
text; ids, numbers, coordinates and amenity names are as served.

### Trying it

`scripts/smoke.ts` drives the built server over stdio against live airbnb.com:
`health`, one listing, and `search` refusing. With `SMOKE_SEARCH=1` and
`AIRBNB_IGNORE_ROBOTS=accept` it also runs one search. That is four or five
requests; run it rarely.

## Limitations

- **The cancellation policy and the price** come back from `listing` only
  for dates: Airbnb states both for a stay, not for a listing.
- **Reviews** are counted and rated, not read: their text is loaded by
  another query this server does not make.
- **Check-in and check-out times** come with dates, from the same query as
  the cancellation policy.
- **Search pages are the 18 or so results** airbnb.com shows per page; follow
  `next_cursor` for more, a page at a time.
- **Airbnb can change its pages** at any time; see `drift` above.

## Other servers for Airbnb

Searched 2026-12-03:

- **Airbnb itself** publishes no MCP server and no public API for stays; its
  API is for approved software partners managing listings.
- **[openbnb-org/mcp-server-airbnb](https://github.com/openbnb-org/mcp-server-airbnb)**
  (MIT, version 0.3.0) is the community server this one learned from: the same
  embedded JSON, search with prices and ratings, and a robots.txt check. In our
  evaluation its search matched airbnb.com, but its listing tool returned empty
  house rules, location, highlights and description, because it reads the
  placeholder sections; fixes waited in open pull requests. It sends a
  browser's User-Agent and geocodes places through Photon and Nominatim.

This one exists for a complete listing (house rules, amenities, host,
location, description), an honest User-Agent, robots.txt followed by default
with an explicit opt-in for search, no third-party geocoding, pacing and
caching built in, and parsers held to saved pages by tests and by `health`.

# @foreverworks/mcp-legislatie

## 0.2.0

### Minor Changes

- legislatie also runs as a Cloudflare Worker (`src/worker.ts`), hosted at https://mcp.foreverworks.com/legislatie. It answers from a nightly copy of the portal, the public dataset foreverworks/surse-oficiale-ro, which holds the codes and the main fiscal, accounting, e-invoicing and company acts with their earlier consolidations. Its tools have the same names. `codes` lists every act held, `search_acts` searches those, an act can be named by its number ("OUG 44/2008"), and each answer says when the copy was last compared with the portal (`checked_at`) and what the copy may lack. `scripts/build-data.ts` builds the copy. Nothing changes in the server that runs on Node: it reads any act from the live portal, as before.

  The hosted answers never say more than the copy records. A text whose form it did not record (a consolidation, or the act as first published and filed under the act's own date) answers with `form: "unrecorded"` and `dated_on` instead of `consolidated_on`, in `codes` too, and `as_of` does not give it for any day: it refuses and says what is held. A part asked for and not found says what the answer would have said of the text read (a consolidation the copy lacks, a preamble it did not record), never that the act has none. Texts are put together one at a time, and a call past a queue of 32 texts, or one that waited 20 s, is refused as busy, to be retried, instead of exhausting the isolate. The calls of one isolate share finished texts only: a place is held as a lease that ends when its holder's call has ended, so a call abandoned by its client never blocks the others. Words after a citation that name a companion document ("Legea 227/2015 normele metodologice", "… ordinul de aplicare") are asked about, not read as the act itself; what a citation says of the text ("cu modificările și completările ulterioare", "republicată", "actualizată") is not. The build's read back compares each consolidation's title, form, preamble, divisions and passages too.

## 0.1.1

### Patch Changes

- Published by this repository's release workflow itself, through npm's trusted publishing: npm shows which commit and run built the package, and no npm token is involved.

## 0.1.0

The first release. Romanian legislation from the Ministry of Justice's Portal Legislativ, in its consolidated form (the text with every amendment worked in), read article by article: the codes by name, any act found by title, text, number or year, an act's outline with its divisions and article ranges, the text of articles by number and range with their path and amendment notes, the numbered points of an act written in points (the Normele metodologice of the Codul fiscal) by division and number or by the article they apply, annexes and the preamble a page at a time, a search inside one act over its articles, points and annexes, and a whole act exported a page at a time with a cursor for keeping a copy. Every earlier consolidation the portal keeps can be read by date with `as_of`. Answers are bounded (25 articles and 60,000 characters of text and notes a call), say which form they read and when it was fetched, and remind that only the text published in Monitorul Oficial is authentic.

Every tool is `read`, and it needs no account or key. Nothing here writes: no tool is `money`.

It speaks MCP protocol revisions 2026-07-28 and 2025-11-25, over stdio and loopback HTTP, and lists the same tools to both.

Older consolidations of the Codul penal and the two procedure codes, which mark some articles with a footnote call after the number ("Articolul 211*)"), are read instead of refused: the number is 211.

Legea 31/1990 (the companies law) and other acts with lettered articles can be read again: "Articolul 270^2 a)" is article `270^2a`. An article label the server cannot read no longer fails the whole act: its label and text stay with the neighbouring article.

A backslash in a table cell is escaped, so one that stands before a `|` no longer splits the cell in two.

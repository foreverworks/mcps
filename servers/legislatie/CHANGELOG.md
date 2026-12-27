# @foreverworks/mcp-legislatie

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

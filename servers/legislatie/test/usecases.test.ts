/**
 * The use cases over the real domain (code registry, page parser, article
 * selection, search, version choice) and the real document cache, with the
 * network replaced at the portal port only: its pages are the captured pages in
 * test/fixtures (test/portalFake.ts). A limit that needs an act bigger than any
 * captured page is tested on a LegalDocument built from the real types.
 */
import { describe, expect, it } from "vitest";

import type { Documents } from "../src/app/documents.js";
import { makeDocuments, portalDocuments } from "../src/app/documents.js";
import { codes } from "../src/app/usecases/codes.js";
import { readAct } from "../src/app/usecases/common.js";
import { health } from "../src/app/usecases/health.js";
import { actOutline } from "../src/app/usecases/outline.js";
import { readArticles } from "../src/app/usecases/readArticles.js";
import { searchActs } from "../src/app/usecases/searchActs.js";
import { searchInAct } from "../src/app/usecases/searchInAct.js";
import { CODES, pageUrl } from "../src/domain/acts.js";
import { asAppError } from "../src/domain/errors.js";
import { cutOutline, remainingSpec } from "../src/domain/outline.js";
import type { Article, Division, LegalDocument } from "../src/domain/types.js";
import { CIVIL, DECREE, depsOf, FETCHED, FISCAL, SEARCH_227, fakePortal } from "./portalFake.js";
import { articleOf, parsedFixture } from "./support.js";

const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (thrown) {
    return asAppError(thrown);
  }
  throw new Error("expected a failure");
};

/** The real cache over the fixture-serving portal. */
const world = () => {
  const portal = fakePortal();
  return { portal, deps: depsOf(portal), documents: makeDocuments(depsOf(portal)) };
};

const request = (act: string, extra: { asOf?: string; fresh?: boolean } = {}) => ({ act, asOf: extra.asOf, fresh: extra.fresh });
const read = (articles: string, extra: { neighbours?: boolean; notes?: boolean; asOf?: string } = {}) => ({
  act: "cod-fiscal",
  articles,
  neighbours: extra.neighbours ?? false,
  notes: extra.notes ?? true,
  asOf: extra.asOf,
  fresh: undefined,
});

// The captured pages, parsed by the real parser, for what the answers must equal.
const fiscal = parsedFixture("cod-fiscal-315385", FISCAL);
const fiscalOlder = parsedFixture("cod-fiscal-314311", 314311);
const decree = parsedFixture("decret-109879", DECREE);

/** An act of any size built from the real types: the Codul fiscal's heading and versions around the given articles and outline. */
const builtAct = (parts: Partial<LegalDocument>): LegalDocument => ({ ...fiscal, ...parts });
const staticDocuments = (doc: LegalDocument): Documents => portalDocuments(async () => ({ doc, fetchedAt: FETCHED }));

const articleOfSize = (ordinal: number, text: string): Article => ({ number: String(ordinal + 1), label: `Articolul ${ordinal + 1}`, heading: "", text, notes: [], path: [], ordinal });
const division = (kind: Division["kind"], label: string, depth: number): Division => ({ kind, label, name: "", depth, firstArticle: undefined, lastArticle: undefined });

describe("readAct", () => {
  it("reads a code's base page for the latest consolidation", async () => {
    const { portal, documents } = world();
    const r = await readAct(documents, request("cod-fiscal"));
    expect(r.doc.docId).toBe(FISCAL);
    expect(r.doc.form).toEqual({ kind: "consolidated", consolidatedOn: "2026-10-25" });
    expect(portal.fetched).toEqual([FISCAL]);
  });

  it("takes a document id and a portal link as well", async () => {
    const { documents } = world();
    expect((await readAct(documents, request("314311"))).doc.docId).toBe(314311);
    expect((await readAct(documents, request("https://legislatie.just.ro/Public/DetaliiDocument/130143"))).doc.docId).toBe(CIVIL);
  });

  it("reads the consolidation in force on the day: the newest one on or before it", async () => {
    const { portal, documents } = world();
    expect((await readAct(documents, request("cod-fiscal", { asOf: "2026-10-24" }))).doc).toMatchObject({ docId: 314311, form: { consolidatedOn: "2026-10-18" } });
    expect((await readAct(documents, request("cod-fiscal", { asOf: "2026-10-18" }))).doc.docId).toBe(314311);
    // The newest consolidation is the base page itself, which the parser lists under the id it was read from.
    expect((await readAct(documents, request("cod-fiscal", { asOf: "2026-10-25" }))).doc.docId).toBe(FISCAL);
    expect(portal.fetched).toEqual([FISCAL, 314311]);
    // From the older page's own id, the newest consolidation is another document and is read as such.
    expect((await readAct(documents, request("314311", { asOf: "2026-10-25" }))).doc).toMatchObject({ docId: 315385, form: { consolidatedOn: "2026-10-25" } });
  });

  it("does not read the page twice when the consolidation is the base page itself", async () => {
    const { portal, documents } = world();
    const r = await readAct(documents, request("cod-civil", { asOf: "2026-06-01" }));
    expect(r.doc.docId).toBe(CIVIL);
    expect(r.doc.versions[0]).toEqual({ docId: CIVIL, consolidatedOn: "2026-05-03" });
    expect(portal.fetched).toEqual([CIVIL]);
  });

  it("refuses a day before every consolidation, naming the earliest one's own document, not the base page", async () => {
    const error = await failure(readAct(world().documents, request("cod-fiscal", { asOf: "2015-12-31" })));
    expect(error).toMatchObject({ kind: "not_found" });
    // The earliest consolidation of the Codul fiscal is document 171769, of 2016-01-01; the base id 171282 serves the newest one.
    expect(error?.message).toContain("the earliest is 2016-01-01, document 171769");
    expect(error?.message).toContain(pageUrl(171769));
    expect(error?.message).not.toContain(pageUrl(FISCAL));
    expect(error?.message).not.toContain("as first published");
  });

  it("refuses as_of for an act the portal never consolidated, and points to its text", async () => {
    const error = await failure(readAct(world().documents, request(String(DECREE), { asOf: "2024-01-01" })));
    expect(error).toMatchObject({ kind: "not_found" });
    expect(error?.message).toContain("lists no consolidation");
    expect(error?.message).toContain(pageUrl(DECREE));
  });

  it("says when the day is later than the newest consolidation", async () => {
    const r = await readAct(world().documents, request("cod-fiscal", { asOf: "2026-12-01" }));
    expect(r.doc.docId).toBe(FISCAL);
    expect(r.note).toContain("2026-10-25");
    expect((await readAct(world().documents, request("cod-fiscal", { asOf: "2026-10-25" }))).note).toBeUndefined();
  });

  it("passes fresh to every read, and refuses a date that is not one", async () => {
    const { portal, documents } = world();
    await readAct(documents, request("cod-fiscal", { asOf: "2026-10-20" }));
    expect(portal.fetched).toEqual([FISCAL, 314311]);
    // Served from the cache while it is fresh ...
    await readAct(documents, request("cod-fiscal", { asOf: "2026-10-20" }));
    expect(portal.fetched).toHaveLength(2);
    // ... and fetched again, the base page and the consolidation both, when asked to.
    await readAct(documents, request("cod-fiscal", { asOf: "2026-10-20", fresh: true }));
    expect(portal.fetched).toEqual([FISCAL, 314311, FISCAL, 314311]);
    expect(await failure(readAct(documents, request("cod-fiscal", { asOf: "2024-02-30" })))).toMatchObject({ kind: "input" });
  });

  it("fails an unknown act with an input error before anything is fetched", async () => {
    const { portal, documents } = world();
    expect(await failure(readAct(documents, request("nu exista")))).toMatchObject({ kind: "input" });
    expect(portal.fetched).toEqual([]);
  });

  it("is not found for a document id the portal does not have", async () => {
    expect(await failure(readAct(world().documents, request("999")))).toMatchObject({ kind: "not_found" });
  });
});

describe("act_outline", () => {
  it("answers the act, its consolidations, divisions, articles and annexes", async () => {
    const a = await actOutline(world().documents, request("cod-fiscal"));
    expect(a).toMatchObject({
      ok: true,
      doc_id: FISCAL,
      title: fiscal.title,
      url: pageUrl(FISCAL),
      form: "consolidated",
      consolidated_on: "2026-10-25",
      fetched_at: new Date(FETCHED).toISOString(),
      versions_total: 93,
      outline_total: 20,
      article_count: 9,
      first_article: "1",
      last_article: "148",
      preamble: "Parlamentul României adoptă prezenta lege.",
      annexes_total: 6,
    });
    expect(a.annexes.map((x) => x.label)).toEqual(fiscal.annexes.map((x) => x.label));
    expect(a.annexes[0]).toEqual({ index: 1, label: "Anexa nr. 1", name: "LISTA SOCIETĂȚILOR", path: ["Titlul II"], chars: fiscal.annexes[0]?.text.length });
    // An act of articles alone has no points to count.
    expect(a.point_count).toBeUndefined();
    expect(a.text_count).toBeUndefined();
    expect(a.authentic_text).toContain("Monitorul Oficial");
    expect(a.versions[0]).toEqual({ doc_id: FISCAL, consolidated_on: "2026-10-25" });
    expect(a.outline[1]).toEqual({ kind: "chapter", label: "Capitolul I", name: "Scopul și sfera de cuprindere a Codului fiscal", depth: 1, first_article: "1", last_article: "2" });
    // A division with no name or no articles leaves those fields out.
    expect(a.outline.find((d) => d.label === "Anexa")).toEqual({ kind: "annex", label: "Anexa", depth: 2 });
    expect(a.outline.find((d) => d.label === "Anexa nr. 1")).toEqual({ kind: "annex", label: "Anexa nr. 1", name: "LISTA SOCIETĂȚILOR", depth: 1 });
    expect(a.as_of).toBeUndefined();
  });

  it("lists only the newest 30 consolidations, newest first, and says how many there are", async () => {
    const a = await actOutline(world().documents, request("cod-fiscal"));
    expect(a.versions).toHaveLength(30);
    expect(a.versions_total).toBe(93);
    expect(a.versions.map((v) => v.consolidated_on)).toEqual(fiscal.versions.slice(0, 30).map((v) => v.consolidatedOn));
    expect(a.note).toContain("newest 30 of 93");
  });

  it("cuts a long outline to the deepest level that fits, and says so", async () => {
    const titles = Array.from({ length: 5 }, (_, i) => division("title", `Titlul ${i + 1}`, 0));
    const chapters = Array.from({ length: 300 }, (_, i) => division("chapter", `Capitolul ${i + 1}`, 1));
    const a = await actOutline(staticDocuments(builtAct({ outline: [...titles, ...chapters] })), request("cod-fiscal"));
    expect(a.outline).toHaveLength(5);
    expect(a.outline_total).toBe(305);
    expect(a.note).toContain("depth 0 (5 of 305)");
  });

  it("reads the consolidation in force on a day", async () => {
    const a = await actOutline(world().documents, request("cod-fiscal", { asOf: "2026-10-20" }));
    expect(a).toMatchObject({ doc_id: 314311, consolidated_on: "2026-10-18", as_of: "2026-10-20", versions_total: 93, article_count: 3, last_article: "8^1" });
  });

  it("leaves out the first and last article of an act with none, and says a basic text is basic", async () => {
    const a = await actOutline(staticDocuments({ ...decree, articles: [] }), request(String(DECREE)));
    expect(a).toMatchObject({ form: "basic", article_count: 0 });
    expect("first_article" in a).toBe(false);
    expect("consolidated_on" in a).toBe(false);
  });

  it("answers a decree the portal never consolidated: basic form, no versions", async () => {
    const a = await actOutline(world().documents, request(String(DECREE)));
    expect(a).toMatchObject({ form: "basic", versions_total: 0, versions: [], article_count: 1, first_article: "UNIC", last_article: "UNIC" });
  });
});

describe("read_articles", () => {
  it("answers articles with heading, path, text and notes", async () => {
    const a = await readArticles(world().documents, read("1-2"));
    expect(a).toMatchObject({ ok: true, count: 2, missing: [], truncated: false });
    expect(a.articles[0]).toEqual({
      number: "1",
      label: "Articolul 1",
      heading: "Scopul și sfera de cuprindere a Codului fiscal",
      path: ["Titlul I", "Capitolul I"],
      text: articleOf(fiscal, "1").text,
      notes: [],
      requested: true,
      cut: false,
    });
    expect(a.articles[0]?.text).toMatch(/^\(1\) Prezentul cod stabilește:/);
    expect(a.articles[1]).toMatchObject({ number: "2", notes: articleOf(fiscal, "2").notes });
    expect(a.articles[1]?.notes).toHaveLength(3);
    expect(a.next_articles).toBeUndefined();
  });

  it("keeps the amendment notes out of the text and drops them from the answer when asked to", async () => {
    const a = await readArticles(world().documents, read("2", { notes: false }));
    expect("notes" in (a.articles[0] ?? {})).toBe(false);
    const noted = await readArticles(world().documents, read("2"));
    for (const note of noted.articles[0]?.notes ?? []) expect(noted.articles[0]?.text).not.toContain(note);
  });

  it("returns neighbours marked as such", async () => {
    const a = await readArticles(world().documents, read("8^1", { neighbours: true }));
    expect(a.articles.map((x) => [x.number, x.requested])).toEqual([
      ["4", false],
      ["8^1", true],
      ["18^2", false],
    ]);
  });

  it("lists the numbers the act does not have, and answers the rest", async () => {
    const a = await readArticles(world().documents, read("2, 99"));
    expect(a.missing).toEqual(["99"]);
    expect(a.articles.map((x) => x.number)).toEqual(["2"]);
    expect(a.note).toContain("no article 99");
  });

  it("is not found when none of the numbers exist, with the act's range", async () => {
    const error = await failure(readArticles(world().documents, read("500")));
    expect(error).toMatchObject({ kind: "not_found" });
    expect(error?.message).toContain("from 1 to 148");
  });

  it("refuses a spec it cannot read before fetching anything", async () => {
    const { portal, documents } = world();
    expect(await failure(readArticles(documents, read("de la 1 la 2")))).toMatchObject({ kind: "input" });
    expect(portal.fetched).toEqual([]);
  });

  it("reads an earlier consolidation's text", async () => {
    const a = await readArticles(world().documents, read("8^1", { asOf: "2026-10-20" }));
    expect(a).toMatchObject({ doc_id: 314311, consolidated_on: "2026-10-18", as_of: "2026-10-20" });
    expect(a.articles[0]?.text).toBe(articleOf(fiscalOlder, "8^1").text);
    // The earlier page holds fewer articles than the latest one: article 4 is not in it.
    expect(await failure(readArticles(world().documents, read("4", { asOf: "2026-10-20" })))).toMatchObject({ kind: "not_found" });
  });

  const big = (count: number, text: string): Documents => staticDocuments(builtAct({ outline: [], articles: Array.from({ length: count }, (_, i) => articleOfSize(i, text)) }));

  it("stops at 25 articles, says truncated and what to ask next", async () => {
    const a = await readArticles(big(40, "x".repeat(10)), read("1-40"));
    expect(a).toMatchObject({ truncated: true, count: 25, next_articles: "26-40" });
    expect(a.note).toContain('Ask next for "26-40"');
  });

  it("stops at 60,000 characters of text", async () => {
    const a = await readArticles(big(30, "x".repeat(5_000)), read("1-30"));
    expect(a.truncated).toBe(true);
    expect(a.count).toBe(12);
    expect(a.next_articles).toBe("13-30");
  });

  it("counts the notes in the 60,000 characters, as the Codul fiscal's article 76 (24,600 characters of notes) showed", async () => {
    const withNotes = (ordinal: number): Article => ({ ...articleOfSize(ordinal, "x".repeat(1_000)), notes: Array.from({ length: 3 }, (_, i) => `${i}`.repeat(8_000)) });
    const documents = staticDocuments(builtAct({ outline: [], articles: Array.from({ length: 10 }, (_, i) => withNotes(i)) }));
    const a = await readArticles(documents, read("1-10"));
    // 25,000 characters an article: two fit in 60,000, the third waits for the next call.
    expect(a).toMatchObject({ truncated: true, count: 2, next_articles: "3-10" });
    expect(a.note).toContain("characters of article text and notes");
    const text = JSON.stringify(a.articles);
    expect(text.length).toBeLessThan(60_000 + 2_000);
    const without = await readArticles(documents, read("1-10", { notes: false }));
    expect(without.count).toBe(10);
    expect(without.truncated).toBe(false);
  });

  it("tells a note an article repeats once, in order", async () => {
    const repeated: Article = { ...articleOfSize(0, "text"), notes: ["first", "second", "first", "third", "second"] };
    const a = await readArticles(staticDocuments(builtAct({ outline: [], articles: [repeated] })), read("1"));
    expect(a.articles[0]?.notes).toEqual(["first", "second", "third"]);
  });

  it("never asks again for an article that was cut, which would cut it at the same place, and names export_act for its rest", async () => {
    const lines = Array.from({ length: 700 }, () => `${"x".repeat(99)}`).join("\n");
    const a = await readArticles(big(2, lines), read("1-2"));
    expect(a.articles[0]).toMatchObject({ requested: true, cut: true });
    expect(a.articles[0]?.text.length).toBeLessThanOrEqual(60_000);
    expect(a.articles[0]?.text.length).toBeGreaterThan(50_000);
    expect(a).toMatchObject({ truncated: true, next_articles: "2" });
    expect(a.note).toContain("export_act");
    const alone = await readArticles(big(1, lines), read("1"));
    expect(alone.next_articles).toBeUndefined();
  });
});

describe("search_acts", () => {
  it("passes the words, number, year and page to the portal and answers the acts", async () => {
    const portal = fakePortal();
    const a = await searchActs(depsOf(portal), { title: " codul fiscal ", text: undefined, number: "227", year: 2015, type: undefined, page: 2 });
    expect(portal.searched).toEqual([{ title: "codul fiscal", number: "227", year: 2015, page: 2 }]);
    // Of the captured page for 227/2015 only the six acts dated 2015 stay; the portal's own page was full.
    expect(a).toMatchObject({ ok: true, page: 2, count: 6, maybe_more: true });
    const [first] = SEARCH_227;
    expect(a.acts[0]).toEqual({ doc_id: first?.docId, type: first?.type, number: first?.number, title: first?.title, issuer: first?.issuer, publication: first?.publication, year: first?.year, in_force_from: first?.inForceFrom, url: first?.url });
    expect(a.note).toContain("at most 10 acts a page");
  });

  it("leaves out the day an act came into force when the portal gives none", async () => {
    const [first] = SEARCH_227;
    const a = await searchActs(depsOf(fakePortal(() => (first === undefined ? [] : [{ ...first, inForceFrom: undefined }]))), { title: "x", text: undefined, number: undefined, year: undefined, type: undefined, page: 0 });
    expect("in_force_from" in (a.acts[0] ?? {})).toBe(false);
    expect(a.maybe_more).toBe(false);
  });

  it("makes the year exact: the portal's year is a starting point, so the acts of other years are dropped and counted", async () => {
    const portal = fakePortal();
    const a = await searchActs(depsOf(portal), { title: undefined, text: undefined, number: "227", year: 2015, type: undefined, page: 0 });
    // The captured page for 227/2015 holds six acts of 2015, one of 2006 (a republished law) and three of 2016.
    expect(a.acts.map((x) => x.year)).toEqual([2015, 2015, 2015, 2015, 2015, 2015]);
    expect(a.count).toBe(6);
    expect(a.note).toContain("4 of this page's 10 acts dated in other years than 2015 were dropped");
    expect(a.note).toContain("fewer than 10 acts and still not be the last");
    // The portal's own page was full, so the next page may hold more, however few were kept.
    expect(a.maybe_more).toBe(true);
    expect(a.note).toContain("ask for page 1");
  });

  it("does not drop an act whose title carries no date, and says it could not check it", async () => {
    const [first] = SEARCH_227;
    const a = await searchActs(depsOf(fakePortal(() => (first === undefined ? [] : [{ ...first, year: undefined }, { ...first, year: 2016 }]))), { title: undefined, text: undefined, number: "227", year: 2015, type: undefined, page: 0 });
    expect(a.count).toBe(1);
    expect(a.note).toContain("1 act whose title carries no date could not be checked");
  });

  it("does not mention a year filter when none was asked, and keeps every act of the page", async () => {
    const a = await searchActs(depsOf(), { title: undefined, text: undefined, number: "227", year: undefined, type: undefined, page: 0 });
    expect(a.count).toBe(10);
    expect(a.note).not.toContain("dropped");
  });

  it("wants at least one of title, text, number and year", async () => {
    const portal = fakePortal();
    expect(await failure(searchActs(depsOf(portal), { title: " ", text: "", number: undefined, year: undefined, type: undefined, page: 0 }))).toMatchObject({ kind: "input" });
    expect(portal.searched).toEqual([]);
  });

  it("filters by type, ignoring case and diacritics, and says it filtered this page only", async () => {
    const a = await searchActs(depsOf(), { title: undefined, text: undefined, number: "227", year: undefined, type: "hotarare", page: 0 });
    expect(a.acts.map((x) => x.doc_id)).toEqual([167009, 177276]);
    expect(a.note).toContain("2 of 10 kept");
  });

  it("says a full page may have more behind it, and what to try when nothing matched", async () => {
    const full = await searchActs(depsOf(), { title: undefined, text: undefined, number: "227", year: undefined, type: undefined, page: 0 });
    expect(full).toMatchObject({ maybe_more: true, count: 10 });
    expect(full.note).toContain("ask for page 1");
    const none = await searchActs(depsOf(), { title: "zzz", text: undefined, number: undefined, year: undefined, type: undefined, page: 0 });
    expect(none).toMatchObject({ count: 0, acts: [], maybe_more: false });
    expect(none.note).toContain("Nothing matched");
  });
});

describe("search_in_act", () => {
  it("finds the articles holding every word, diacritics and case ignored", async () => {
    const a = await searchInAct(world().documents, { act: "cod-fiscal", query: "Principiile fiscalitatii", limit: 10, asOf: undefined, fresh: undefined });
    expect(a).toMatchObject({ ok: true, query: "Principiile fiscalitatii" });
    expect(a.hits[0]).toMatchObject({ number: "3", label: "Articolul 3", heading: "Principiile fiscalității", path: ["Titlul I", "Capitolul II"] });
    expect(a.count).toBe(a.hits.length);
    for (const hit of a.hits) expect(hit.excerpt.length).toBeGreaterThan(0);
  });

  it("searches an earlier consolidation, and says when nothing matched", async () => {
    const a = await searchInAct(world().documents, { act: "cod-fiscal", query: "principiile fiscalitatii", limit: 10, asOf: "2026-10-20", fresh: undefined });
    // The earlier captured page holds only articles 1, 2 and 8^1.
    expect(a).toMatchObject({ doc_id: 314311, count: 0, hits: [] });
    expect(a.note).toContain("No part of the act holds every word");
  });

  it("says when the hits are only partial matches, and not when every word is held", async () => {
    const full = await searchInAct(world().documents, { act: "cod-fiscal", query: "Principiile fiscalitatii", limit: 10, asOf: undefined, fresh: undefined });
    expect(full).toMatchObject({ partial: false });
    expect(full.note).toBeUndefined();
    const partial = await searchInAct(world().documents, { act: "cod-fiscal", query: "principiile fiscalitatii zmeura", limit: 10, asOf: undefined, fresh: undefined });
    expect(partial).toMatchObject({ partial: true });
    expect(partial.hits[0]).toMatchObject({ number: "3" });
    expect(partial.note).toContain("these hold most of them");
  });

  it("refuses a query with no words", async () => {
    expect(await failure(searchInAct(world().documents, { act: "cod-fiscal", query: "  ", limit: 10, asOf: undefined, fresh: undefined }))).toMatchObject({ kind: "input" });
  });
});

describe("health", () => {
  it("says the search service answers and how long it took", async () => {
    let t = 1_000;
    const a = await health(depsOf(fakePortal(), () => (t += 40)));
    expect(a).toMatchObject({ ok: true, source: "https://legislatie.just.ro/", search_service: "answering", took_ms: 40, codes: CODES.length });
  });

  it("keeps the portal's failure and adds how long it waited", async () => {
    const portal = fakePortal();
    portal.failPing({ kind: "api", status: 403, message: "the portal answered 403" });
    const error = await failure(health(depsOf(portal)));
    expect(error).toMatchObject({ kind: "api", status: 403 });
    expect(error?.message).toContain("the portal answered 403");
    expect(error?.message).toContain("ms");
  });
});

describe("codes", () => {
  it("lists every code with its key, act, document id, page and aliases, and reads no portal", () => {
    const answer = codes();
    expect(answer.count).toBe(CODES.length);
    expect(answer.codes).toEqual(CODES.map((c) => ({ key: c.key, name: c.name, act: c.act, doc_id: c.docId, url: pageUrl(c.docId), aliases: [...c.aliases] })));
    expect(answer.codes.find((c) => c.key === "cod-fiscal")).toMatchObject({ act: "Legea nr. 227/2015", doc_id: FISCAL, url: "https://legislatie.just.ro/Public/DetaliiDocument/171282" });
  });
});

describe("cutOutline", () => {
  const d = (depth: number) => division("chapter", "C", depth);
  it("keeps a short outline whole", () => {
    expect(cutOutline([d(0), d(1)], 5).kind).toBe("whole");
  });
  it("keeps the deepest level that fits", () => {
    const outline = [d(0), d(1), d(2), d(2), d(2), d(1), d(2)];
    expect(cutOutline(outline, 4)).toMatchObject({ kind: "depth", depth: 1, items: [outline[0], outline[1], outline[5]] });
  });
  it("falls back to the first divisions when even the outermost level is too long", () => {
    const outline = Array.from({ length: 10 }, () => d(0));
    expect(cutOutline(outline, 3)).toMatchObject({ kind: "first", items: outline.slice(0, 3) });
  });
});

describe("remainingSpec", () => {
  const articles = (...numbers: number[]) => numbers.map((n) => articleOfSize(n, ""));
  it("joins neighbours into ranges and leaves out what is done", () => {
    expect(remainingSpec(articles(0, 1, 2, 3, 7, 9, 10), new Set(["2"]), 20)).toBe("1, 3-4, 8, 10-11");
  });
  it("is undefined when nothing is left, and cuts the list at the group limit", () => {
    expect(remainingSpec(articles(0, 1), new Set(["1", "2"]), 20)).toBeUndefined();
    expect(remainingSpec(articles(0, 2, 4, 6), new Set(), 2)).toBe("1, 3");
  });
});

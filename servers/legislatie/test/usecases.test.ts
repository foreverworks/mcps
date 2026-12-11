/**
 * The use cases over a fake portal and fake documents. The pure domain modules
 * another slice writes are stood in for (test/fakeDomain.ts); delete the
 * `vi.mock` lines to run the same tests against the real ones.
 */
import { describe, expect, it, vi } from "vitest";

import { asAppError } from "../src/domain/errors.js";
import { cutOutline, remainingSpec } from "../src/domain/outline.js";
import type { LegalDocument } from "../src/domain/types.js";
import { codes } from "../src/app/usecases/codes.js";
import { readAct } from "../src/app/usecases/common.js";
import { health } from "../src/app/usecases/health.js";
import { actOutline } from "../src/app/usecases/outline.js";
import { readArticles } from "../src/app/usecases/readArticles.js";
import { searchActs } from "../src/app/usecases/searchActs.js";
import { searchInAct } from "../src/app/usecases/searchInAct.js";
import { article, DOCS, division, FETCHED, fakeDeps, fakeDocuments, fakePortal } from "./fixtures.js";

vi.mock("../src/domain/acts.js", async () => await import("./fakeDomain.js"));
vi.mock("../src/domain/articles.js", async () => await import("./fakeDomain.js"));
vi.mock("../src/domain/search.js", async () => await import("./fakeDomain.js"));
vi.mock("../src/domain/versions.js", async () => await import("./fakeDomain.js"));

const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (thrown) {
    return asAppError(thrown);
  }
  throw new Error("expected a failure");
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

describe("readAct", () => {
  it("reads a code's base page for the latest consolidation", async () => {
    const docs = fakeDocuments();
    const r = await readAct(docs, request("cod-fiscal"));
    expect(r.doc.docId).toBe(100);
    expect(docs.reads).toEqual([{ docId: 100, fresh: false }]);
  });

  it("takes a document id and a portal link as well", async () => {
    const docs = fakeDocuments();
    expect((await readAct(docs, request("102"))).doc.docId).toBe(102);
    expect((await readAct(docs, request("https://legislatie.just.ro/Public/DetaliiDocument/103"))).doc.docId).toBe(103);
  });

  it("reads the consolidation in force on the day: the newest one on or before it", async () => {
    const docs = fakeDocuments();
    expect((await readAct(docs, request("cod-fiscal", { asOf: "2024-12-31" }))).doc.docId).toBe(102);
    expect((await readAct(docs, request("cod-fiscal", { asOf: "2024-06-01" }))).doc.docId).toBe(102);
    expect((await readAct(docs, request("cod-fiscal", { asOf: "2023-01-01" }))).doc.docId).toBe(103);
    expect(docs.reads.slice(0, 2)).toEqual([
      { docId: 100, fresh: false },
      { docId: 102, fresh: false },
    ]);
  });

  it("does not read the page twice when the consolidation is the base page itself", async () => {
    const docs = fakeDocuments({ ...DOCS, 100: { ...DOCS[100]!, versions: [{ docId: 100, consolidatedOn: "2025-03-01" }] } });
    const r = await readAct(docs, request("cod-fiscal", { asOf: "2025-06-01" }));
    expect(r.doc.docId).toBe(100);
    expect(docs.reads).toHaveLength(1);
  });

  it("refuses a day before every consolidation, naming the earliest date and the base page", async () => {
    const error = await failure(readAct(fakeDocuments(), request("cod-fiscal", { asOf: "2022-12-31" })));
    expect(error).toMatchObject({ kind: "not_found" });
    expect(error?.message).toContain("2023-01-01");
    expect(error?.message).toContain("https://legislatie.just.ro/Public/DetaliiDocument/100");
  });

  it("refuses as_of for an act the portal never consolidated, and points to its text", async () => {
    const error = await failure(readAct(fakeDocuments(), request("200", { asOf: "2024-01-01" })));
    expect(error).toMatchObject({ kind: "not_found" });
    expect(error?.message).toContain("lists no consolidation");
  });

  it("says when the day is later than the newest consolidation", async () => {
    const r = await readAct(fakeDocuments(), request("cod-fiscal", { asOf: "2026-12-01" }));
    expect(r.doc.docId).toBe(101);
    expect(r.note).toContain("2025-03-01");
  });

  it("passes fresh to every read, and refuses a date that is not one", async () => {
    const docs = fakeDocuments();
    await readAct(docs, request("cod-fiscal", { asOf: "2024-07-01", fresh: true }));
    expect(docs.reads.every((r) => r.fresh)).toBe(true);
    expect(await failure(readAct(docs, request("cod-fiscal", { asOf: "2024-02-30" })))).toMatchObject({ kind: "input" });
  });

  it("fails an unknown act with an input error before anything is fetched", async () => {
    const docs = fakeDocuments();
    expect(await failure(readAct(docs, request("nu exista")))).toMatchObject({ kind: "input" });
    expect(docs.reads).toEqual([]);
  });
});

describe("act_outline", () => {
  it("answers the act, its consolidations, divisions, articles and annexes", async () => {
    const a = await actOutline(fakeDocuments(), request("cod-fiscal"));
    expect(a).toMatchObject({
      ok: true,
      doc_id: 100,
      title: "Legea nr. 1/2099 privind Codul fiscal",
      url: "https://legislatie.just.ro/Public/DetaliiDocument/100",
      form: "consolidated",
      consolidated_on: "2025-03-01",
      fetched_at: new Date(FETCHED).toISOString(),
      versions_total: 3,
      outline_total: 5,
      article_count: 8,
      first_article: "1",
      last_article: "7",
      preamble_chars: DOCS[100]!.preamble.length,
      annexes: ["Anexa nr. 1"],
      annexes_total: 1,
    });
    expect(a.authentic_text).toContain("Monitorul Oficial");
    expect(a.versions[0]).toEqual({ doc_id: 101, consolidated_on: "2025-03-01" });
    expect(a.outline[1]).toEqual({ kind: "chapter", label: "Capitolul I", name: "Scop", depth: 1, first_article: "1", last_article: "2" });
    // A division with no name or no articles leaves those fields out.
    expect(a.outline[4]).toEqual({ kind: "annex", label: "Anexa nr. 1", depth: 0 });
    expect(a.as_of).toBeUndefined();
  });

  it("lists only the newest 30 consolidations, newest first, and says how many there are", async () => {
    const versions = Array.from({ length: 45 }, (_, i) => ({ docId: 1000 + i, consolidatedOn: `${2010 + Math.floor(i / 4)}-${String((i % 4) * 3 + 1).padStart(2, "0")}-01` }));
    const many: LegalDocument = { ...DOCS[100]!, versions };
    const a = await actOutline(fakeDocuments({ 100: many }), request("100"));
    expect(a.versions).toHaveLength(30);
    expect(a.versions_total).toBe(45);
    expect(a.versions[0]?.consolidated_on).toBe("2021-01-01");
    expect((a.versions[29]?.consolidated_on ?? "") > "2012").toBe(true);
    expect(a.note).toContain("newest 30 of 45");
  });

  it("cuts a long outline to the deepest level that fits, and says so", async () => {
    const titles = Array.from({ length: 5 }, (_, i) => division("title", `Titlul ${i + 1}`, "", 0));
    const chapters = Array.from({ length: 300 }, (_, i) => division("chapter", `Capitolul ${i + 1}`, "", 1));
    const long: LegalDocument = { ...DOCS[100]!, outline: [...titles, ...chapters] };
    const a = await actOutline(fakeDocuments({ 100: long }), request("100"));
    expect(a.outline).toHaveLength(5);
    expect(a.outline_total).toBe(305);
    expect(a.note).toContain("depth 0 (5 of 305)");
  });

  it("reads the consolidation in force on a day", async () => {
    const a = await actOutline(fakeDocuments(), request("cod-fiscal", { asOf: "2024-07-01" }));
    expect(a).toMatchObject({ doc_id: 102, consolidated_on: "2024-06-01", as_of: "2024-07-01", versions_total: 3 });
  });

  it("leaves out the first and last article of an act with none, and says a basic text is basic", async () => {
    const a = await actOutline(fakeDocuments({ 7: { ...DOCS[200]!, docId: 7, articles: [] } }), request("7"));
    expect(a).toMatchObject({ form: "basic", article_count: 0 });
    expect("first_article" in a).toBe(false);
    expect("consolidated_on" in a).toBe(false);
  });
});

describe("read_articles", () => {
  it("answers articles with heading, path, text and notes", async () => {
    const a = await readArticles(fakeDocuments(), read("1-2"));
    expect(a).toMatchObject({ ok: true, count: 2, missing: [], truncated: false });
    expect(a.articles[0]).toEqual({
      number: "1",
      label: "Articolul 1",
      heading: "Scop",
      path: ["Titlul I", "Capitolul I"],
      text: "(1) Prezentul cod stabileşte regulile exemplului.\n(2) Se aplică tuturor.",
      notes: ["Alineatul (2) a fost introdus prin Legea nr. 9/2024."],
      requested: true,
      cut: false,
    });
    expect(a.next_articles).toBeUndefined();
  });

  it("leaves the notes out when asked to", async () => {
    const a = await readArticles(fakeDocuments(), read("1", { notes: false }));
    expect("notes" in (a.articles[0] ?? {})).toBe(false);
  });

  it("returns neighbours marked as such", async () => {
    const a = await readArticles(fakeDocuments(), read("4^1", { neighbours: true }));
    expect(a.articles.map((x) => [x.number, x.requested])).toEqual([
      ["4", false],
      ["4^1", true],
      ["5", false],
    ]);
  });

  it("lists the numbers the act does not have, and answers the rest", async () => {
    const a = await readArticles(fakeDocuments(), read("2, 99"));
    expect(a.missing).toEqual(["99"]);
    expect(a.articles.map((x) => x.number)).toEqual(["2"]);
    expect(a.note).toContain("no article 99");
  });

  it("is not found when none of the numbers exist, with the act's range", async () => {
    const error = await failure(readArticles(fakeDocuments(), read("500")));
    expect(error).toMatchObject({ kind: "not_found" });
    expect(error?.message).toContain("from 1 to 7");
  });

  it("refuses a spec it cannot read before fetching anything", async () => {
    const docs = fakeDocuments();
    expect(await failure(readArticles(docs, read("de la 1 la 2")))).toMatchObject({ kind: "input" });
    expect(docs.reads).toEqual([]);
  });

  it("reads an earlier consolidation's text", async () => {
    const a = await readArticles(fakeDocuments(), read("2", { asOf: "2024-07-01" }));
    expect(a).toMatchObject({ doc_id: 102, consolidated_on: "2024-06-01", as_of: "2024-07-01" });
    expect(a.articles[0]?.text).toBe("Cota este de 16%.");
  });

  const big = (count: number, size: number): LegalDocument => ({
    ...DOCS[100]!,
    outline: [],
    articles: Array.from({ length: count }, (_, i) => article(i, String(i + 1), "", "x".repeat(size))),
  });

  it("stops at 25 articles, says truncated and what to ask next", async () => {
    const a = await readArticles(fakeDocuments({ 100: big(40, 10) }), read("1-40"));
    expect(a).toMatchObject({ truncated: true, count: 25, next_articles: "26-40" });
    expect(a.note).toContain('Ask next for "26-40"');
  });

  it("stops at 60,000 characters of text", async () => {
    const a = await readArticles(fakeDocuments({ 100: big(30, 5_000) }), read("1-30"));
    expect(a.truncated).toBe(true);
    expect(a.count).toBe(12);
    expect(a.next_articles).toBe("13-30");
  });

  it("joins what is left into ranges, and asks again for an article that was cut", async () => {
    const a = await readArticles(fakeDocuments({ 100: big(1, 70_000) }), read("1"));
    expect(a.articles[0]).toMatchObject({ requested: true, cut: true });
    expect(a.articles[0]?.text).toHaveLength(60_000);
    expect(a).toMatchObject({ truncated: true, next_articles: "1" });
    expect(a.note).toContain("marked cut");
  });
});

describe("search_acts", () => {
  it("passes the words, number, year and page to the portal and answers the acts", async () => {
    const portal = fakePortal();
    const a = await searchActs(fakeDeps(portal), { title: " codul fiscal ", text: undefined, number: "1", year: 2099, type: undefined, page: 2 });
    expect(portal.searched).toEqual([{ title: "codul fiscal", number: "1", year: 2099, page: 2 }]);
    expect(a).toMatchObject({ ok: true, page: 2, count: 2, maybe_more: false });
    expect(a.acts[0]).toEqual({ doc_id: 100, type: "LEGE", number: "1", title: "privind Codul fiscal", issuer: "PARLAMENTUL", publication: "Monitorul Oficial 10/2099", in_force_from: "2099-01-01", url: "https://legislatie.just.ro/Public/DetaliiDocument/100" });
    expect("in_force_from" in (a.acts[1] ?? {})).toBe(false);
    expect(a.note).toContain("at most 10 acts a page");
  });

  it("wants at least one of title, text, number and year", async () => {
    const portal = fakePortal();
    expect(await failure(searchActs(fakeDeps(portal), { title: " ", text: "", number: undefined, year: undefined, type: undefined, page: 0 }))).toMatchObject({ kind: "input" });
    expect(portal.searched).toEqual([]);
  });

  it("filters by type, ignoring case and diacritics, and says it filtered this page only", async () => {
    const a = await searchActs(fakeDeps(), { title: "exemple", text: undefined, number: undefined, year: undefined, type: "ordonanta", page: 0 });
    expect(a.acts.map((x) => x.doc_id)).toEqual([200]);
    expect(a.note).toContain("1 of 2 kept");
  });

  it("says a full page may have more behind it, and what to try when nothing matched", async () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ docId: i + 1, type: "LEGE", number: String(i), title: "t", issuer: "", publication: "", inForceFrom: undefined, url: "u" }));
    const full = await searchActs(fakeDeps(fakePortal(() => ten)), { title: "t", text: undefined, number: undefined, year: undefined, type: undefined, page: 0 });
    expect(full).toMatchObject({ maybe_more: true, count: 10 });
    expect(full.note).toContain("ask for page 1");
    const none = await searchActs(fakeDeps(fakePortal(() => [])), { title: "zzz", text: undefined, number: undefined, year: undefined, type: undefined, page: 0 });
    expect(none).toMatchObject({ count: 0, acts: [], maybe_more: false });
    expect(none.note).toContain("Nothing matched");
  });
});

describe("search_in_act", () => {
  it("finds the articles holding every word, diacritics and case ignored", async () => {
    const a = await searchInAct(fakeDocuments(), { act: "cod-fiscal", query: "Definitii contribuabil", limit: 10, asOf: undefined, fresh: undefined });
    expect(a).toMatchObject({ ok: true, query: "Definitii contribuabil", count: 1 });
    expect(a.hits[0]).toMatchObject({ number: "4", label: "Articolul 4", heading: "Definiţii", path: ["Titlul II"] });
  });

  it("searches an earlier consolidation, and says when nothing matched", async () => {
    const a = await searchInAct(fakeDocuments(), { act: "cod-fiscal", query: "cota 99", limit: 10, asOf: "2024-07-01", fresh: undefined });
    expect(a).toMatchObject({ doc_id: 102, count: 0, hits: [] });
    expect(a.note).toContain("No article holds every word");
  });

  it("refuses a query with no words", async () => {
    expect(await failure(searchInAct(fakeDocuments(), { act: "cod-fiscal", query: "  ", limit: 10, asOf: undefined, fresh: undefined }))).toMatchObject({ kind: "input" });
  });
});

describe("health", () => {
  it("says the search service answers and how long it took", async () => {
    let t = 1_000;
    const deps = fakeDeps(fakePortal(), () => (t += 40));
    expect(await health(deps)).toMatchObject({ ok: true, source: "https://legislatie.just.ro/", search_service: "answering", codes: 2 });
  });

  it("keeps the portal's failure and adds how long it waited", async () => {
    const portal = fakePortal();
    portal.failPing({ kind: "api", status: 403, message: "the portal answered 403" });
    const error = await failure(health(fakeDeps(portal)));
    expect(error).toMatchObject({ kind: "api", status: 403 });
    expect(error?.message).toContain("the portal answered 403");
    expect(error?.message).toContain("ms");
  });
});

describe("codes", () => {
  it("lists every code with its key, act, document id, page and aliases, and reads no portal", () => {
    expect(codes()).toMatchObject({ count: 2, codes: [{ key: "cod-fiscal", name: "Codul fiscal", act: "Legea nr. 1/2099", doc_id: 100, url: "https://legislatie.just.ro/Public/DetaliiDocument/100", aliases: ["cod fiscal", "codul fiscal"] }, { key: "cod-civil" }] });
  });
});

describe("cutOutline", () => {
  const d = (depth: number) => division("chapter", "C", "", depth);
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
  const articles = (...numbers: number[]) => numbers.map((n) => article(n, String(n + 1), "", ""));
  it("joins neighbours into ranges and leaves out what is done", () => {
    expect(remainingSpec(articles(0, 1, 2, 3, 7, 9, 10), new Set(["2"]), 20)).toBe("1, 3-4, 8, 10-11");
  });
  it("is undefined when nothing is left, and cuts the list at the group limit", () => {
    expect(remainingSpec(articles(0, 1), new Set(["1", "2"]), 20)).toBeUndefined();
    expect(remainingSpec(articles(0, 2, 4, 6), new Set(), 2)).toBe("1, 3");
  });
});

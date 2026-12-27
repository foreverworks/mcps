/**
 * export_act: a whole act a page at a time, over the real parser and cache with only the portal faked, and the
 * paging itself on small limits.
 */
import { describe, expect, it } from "vitest";

import { type Documents, makeDocuments, portalDocuments } from "../src/app/documents.js";
import { exportAct, MAX_EXPORT_CHARS } from "../src/app/usecases/exportAct.js";
import { asAppError } from "../src/domain/errors.js";
import { type ExportItem, exportPage, type ExportPosition, START } from "../src/domain/export.js";
import type { LegalDocument } from "../src/domain/types.js";
import { depsOf, FETCHED, fakePortal, FISCAL, NORMS } from "./portalFake.js";
import { parsedFixture } from "./support.js";

const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (thrown) {
    return asAppError(thrown);
  }
  throw new Error("expected a failure");
};

const norms = parsedFixture("norme-cod-fiscal-174823", NORMS);
const fiscal = parsedFixture("cod-fiscal-315385", FISCAL);

/** The code with 400 articles of about 1,000 characters each: big enough for several pages. */
const big: LegalDocument = {
  ...fiscal,
  articles: Array.from({ length: 400 }, (_, at) => ({
    number: String(at + 1),
    label: `Articolul ${at + 1}`,
    heading: at % 2 === 0 ? `Titlul articolului ${at + 1}` : "",
    text: Array.from({ length: 10 }, (__, line) => `(${line + 1}) Rândul ${line + 1} al articolului ${at + 1}, ${"text ".repeat(18)}`).join("\n"),
    notes: at % 7 === 0 ? [`Modificat de legea nr. ${at}/2020.`] : [],
    path: [`Titlul ${Math.floor(at / 100) + 1}`],
    ordinal: at,
  })),
};

const request = (act: string, cursor?: string, extra: { notes?: boolean; asOf?: string } = {}) => ({ act, cursor, notes: extra.notes ?? true, asOf: extra.asOf, fresh: undefined });

/** Every page of a domain export on the given limits. */
const allPages = (doc: LegalDocument, maxChars: number, maxItems = 1000): ExportItem[][] => {
  const pages: ExportItem[][] = [];
  let from: ExportPosition | undefined = START;
  while (from !== undefined) {
    const page = exportPage(doc, from, { maxItems, maxChars, notes: true });
    expect(page.items.length).toBeGreaterThan(0);
    pages.push([...page.items]);
    from = page.next;
  }
  return pages;
};

/** Each part's pieces, joined back by their offsets, must be its text, with nothing lost between two pieces but a line break. */
const checkWhole = (doc: LegalDocument, items: readonly ExportItem[]) => {
  const texts = new Map<string, { text: string; pieces: ExportItem[] }>();
  const keyOf = (item: ExportItem) => `${item.kind}|${item.number ?? ""}|${item.position ?? ""}|${item.label}`;
  const source = (item: ExportItem): string => {
    switch (item.kind) {
      case "preamble":
        return doc.preamble;
      case "article":
        return doc.articles.find((a) => a.number === item.number)?.text ?? "";
      case "annex":
        return doc.annexes[(item.position ?? 0) - 1]?.text ?? "";
      default:
        return doc.points[(item.position ?? 0) - 1]?.text ?? "";
    }
  };
  for (const item of items) {
    const key = keyOf(item);
    const entry = texts.get(key) ?? { text: source(item), pieces: [] };
    entry.pieces.push(item);
    texts.set(key, entry);
  }
  for (const { text, pieces } of texts.values()) {
    expect(pieces[0]?.offset).toBe(0);
    for (const [at, piece] of pieces.entries()) {
      expect(text.slice(piece.offset, piece.offset + piece.text.length)).toBe(piece.text);
      expect(piece.chars).toBe(text.length);
      expect(piece.continues).toBe(at < pieces.length - 1);
      const next = pieces[at + 1];
      if (next !== undefined) expect(text.slice(piece.offset + piece.text.length, next.offset).trim()).toBe("");
      else expect(piece.offset + piece.text.length).toBe(text.length);
    }
  }
  return texts.size;
};

describe("exportPage", () => {
  it("reads every article, point and annex once, in order, on one roomy page", () => {
    const [page, ...rest] = allPages(fiscal, 100_000_000);
    expect(rest).toEqual([]);
    const kinds = (page ?? []).map((item) => item.kind);
    expect(kinds.filter((k) => k === "article")).toHaveLength(fiscal.articles.length);
    expect(kinds.filter((k) => k === "annex")).toHaveLength(fiscal.annexes.length);
    expect(kinds.indexOf("annex")).toBeGreaterThan(kinds.lastIndexOf("article"));
    expect(checkWhole(fiscal, page ?? [])).toBe(fiscal.articles.length + fiscal.annexes.length + (fiscal.preamble === "" ? 0 : 1) + fiscal.points.length);
  });

  it("splits parts longer than a page at lines, and loses nothing", () => {
    const pages = allPages(norms, 2_000);
    expect(pages.length).toBeGreaterThan(10);
    for (const page of pages) {
      const size = page.reduce((sum, item) => sum + item.text.length + (item.notes ?? []).reduce((n, note) => n + note.length, 0), 0);
      // A page goes over only when one part's notes alone are longer than the page.
      if (page.length > 1 || (page[0]?.notes ?? []).join("").length < 1_000) expect(size).toBeLessThanOrEqual(2_000);
    }
    const items = pages.flat();
    expect(items.some((item) => item.continues)).toBe(true);
    expect(checkWhole(norms, items)).toBe(norms.points.length + norms.annexes.length + (norms.preamble === "" ? 0 : 1));
  });

  it("stops at the item limit and goes on from there", () => {
    const pages = allPages(big, 100_000_000, 50);
    expect(pages[0]).toHaveLength(50);
    expect(pages.flat()).toHaveLength(big.articles.length + big.annexes.length + (big.preamble === "" ? 0 : 1));
  });

  it("gives a part whose notes are longer than half a page its notes whole and half a page of text", () => {
    const article = { ...(big.articles[0] as LegalDocument["articles"][number]), notes: ["n".repeat(1_500)] };
    const doc: LegalDocument = { ...big, preamble: "", articles: [article], annexes: [], points: [] };
    const page = exportPage(doc, START, { maxItems: 10, maxChars: 2_000, notes: true });
    expect(page.items[0]?.notes).toEqual(article.notes);
    expect(page.items[0]?.text.length).toBeLessThanOrEqual(1_000);
    expect(page.items[0]?.continues).toBe(true);
    expect(checkWhole(doc, allPages(doc, 2_000).flat())).toBe(1);
  });

  it("goes on past a section the act does not have", () => {
    const page = exportPage(fiscal, { section: "points", index: 0, offset: 0 }, { maxItems: 1000, maxChars: 100_000_000, notes: false });
    expect(page.items.every((item) => item.kind === "annex")).toBe(true);
    expect(page.items).toHaveLength(fiscal.annexes.length);
  });

  it("refuses a position outside the act", () => {
    expect(() => exportPage(norms, { section: "articles", index: 5, offset: 0 }, { maxItems: 10, maxChars: 1000, notes: false })).toThrow();
    expect(() => exportPage(norms, { section: "points", index: 0, offset: 10_000_000 }, { maxItems: 10, maxChars: 1000, notes: false })).toThrow();
  });
});

describe("export_act", () => {
  const documents = (): Documents => makeDocuments(depsOf(fakePortal()));
  const bigDocuments: Documents = portalDocuments(async () => ({ doc: big, fetchedAt: FETCHED }));

  it("pages a whole act by cursor, every page on the same consolidation, and says when it is done", async () => {
    const items: ExportItem[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await exportAct(bigDocuments, request("cod-fiscal", cursor));
      pages++;
      expect(page).toMatchObject({ ok: true, doc_id: big.docId, form: "consolidated" });
      expect(page.totals).toEqual({ preamble: big.preamble !== "", articles: 400, points: 0, annexes: big.annexes.length });
      for (const item of page.items) items.push({ number: undefined, heading: undefined, name: undefined, position: undefined, notes: undefined, ...item });
      const size = page.items.reduce((sum, item) => sum + item.text.length + (item.notes ?? []).reduce((n, note) => n + note.length, 0), 0);
      expect(size).toBeLessThanOrEqual(MAX_EXPORT_CHARS);
      if (page.done) {
        expect(page.next_cursor).toBeUndefined();
        break;
      }
      expect(page.next_cursor).toBeDefined();
      cursor = page.next_cursor;
    }
    expect(pages).toBeGreaterThan(1);
    expect(checkWhole(big, items)).toBe(big.articles.length + big.annexes.length + (big.preamble === "" ? 0 : 1));
    expect(items.find((item) => item.kind === "article" && item.number === "291")).toMatchObject({ path: ["Titlul 3"], heading: "Titlul articolului 291" });
  });

  it("leaves the notes out when asked", async () => {
    const page = await exportAct(documents(), request("norme-cod-fiscal", undefined, { notes: false }));
    expect(page.items.every((item) => item.notes === undefined)).toBe(true);
  });

  it("refuses a cursor it did not hand out, and one taken to another as_of", async () => {
    expect(await failure(exportAct(documents(), request("norme-cod-fiscal", "not-a-cursor")))).toMatchObject({ kind: "input" });
    const first = await exportAct(bigDocuments, request("cod-fiscal"));
    expect(first.next_cursor).toBeDefined();
    expect(await failure(exportAct(bigDocuments, request("cod-fiscal", first.next_cursor, { asOf: "2024-01-01" })))).toMatchObject({ kind: "input" });
  });

  it("refuses a cursor taken to another act, naming the one it belongs to", async () => {
    const first = await exportAct(bigDocuments, request("cod-fiscal"));
    const refused = await failure(exportAct(bigDocuments, request("cod-civil", first.next_cursor)));
    expect(refused).toMatchObject({ kind: "input" });
    expect(refused?.message).toContain("belongs to an export of document");
  });

  it("keeps the as_of it began with when a later page leaves it out", async () => {
    const asOf = fiscal.versions.map((v) => v.consolidatedOn).sort().at(-1) ?? "2024-01-01";
    const first = await exportAct(bigDocuments, request("cod-fiscal", undefined, { asOf }));
    const second = await exportAct(bigDocuments, request("cod-fiscal", first.next_cursor));
    expect(second.as_of).toBe(asOf);
  });

  it("refuses to go on when the portal now serves another consolidation", async () => {
    let served: LegalDocument = big;
    const changing: Documents = portalDocuments(async () => ({ doc: served, fetchedAt: FETCHED }));
    const first = await exportAct(changing, request(String(FISCAL)));
    served = { ...big, form: { kind: "consolidated", consolidatedOn: "2099-01-01" } };
    const refused = await failure(exportAct(changing, request(String(FISCAL), first.next_cursor)));
    expect(refused).toMatchObject({ kind: "input" });
    expect(refused?.message).toContain("changed since this export began");
  });
});

/**
 * read_points, read_annex and what act_outline and read_articles say about the parts of an act that are not
 * articles, over the real parser and cache with only the portal faked (test/portalFake.ts).
 */
import { describe, expect, it } from "vitest";

import { type Documents, makeDocuments, portalDocuments } from "../src/app/documents.js";
import { actOutline } from "../src/app/usecases/outline.js";
import { MAX_ANNEX_CHARS, readAnnex } from "../src/app/usecases/readAnnex.js";
import { readArticles } from "../src/app/usecases/readArticles.js";
import { MAX_POINTS, readPoints } from "../src/app/usecases/readPoints.js";
import { asAppError } from "../src/domain/errors.js";
import type { LegalDocument } from "../src/domain/types.js";
import { BUDGET_NORMS, depsOf, FETCHED, fakePortal, FISCAL, NORMS } from "./portalFake.js";
import { parsedFixture } from "./support.js";

const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (thrown) {
    return asAppError(thrown);
  }
  throw new Error("expected a failure");
};

const documents = (): Documents => makeDocuments(depsOf(fakePortal()));
const staticDocuments = (doc: LegalDocument): Documents => portalDocuments(async () => ({ doc, fetchedAt: FETCHED }));

const points = (act: string, extra: { division?: string | undefined; points?: string | undefined; article?: string; notes?: boolean } = {}) => ({
  act,
  division: extra.division,
  points: extra.points,
  article: extra.article,
  notes: extra.notes ?? true,
  asOf: undefined,
  fresh: undefined,
});
const annex = (act: string, which: string, extra: { division?: string; offset?: number; notes?: boolean } = {}) => ({
  act,
  annex: which,
  division: extra.division,
  offset: extra.offset ?? 0,
  notes: extra.notes ?? true,
  asOf: undefined,
  fresh: undefined,
});

const norms = parsedFixture("norme-cod-fiscal-174823", NORMS);

describe("read_points", () => {
  it("reads a point of the norms by its title and number, by the code's key, with what it applies", async () => {
    const a = await readPoints(documents(), points("norme-cod-fiscal", { division: "Titlul II", points: "13" }));
    expect(a).toMatchObject({ ok: true, doc_id: NORMS, form: "consolidated", count: 1, missing: [], truncated: false });
    expect(a.points[0]).toMatchObject({
      position: 6,
      kind: "point",
      number: "13",
      label: "13.",
      path: ["Titlul II", "Capitolul II", "Secţiunea a 5-a"],
      applies_to: "art. 25 alin. (1) din Codul fiscal",
      cut: false,
    });
    expect(a.points[0]?.text.startsWith("(1) În aplicarea prevederilor art. 25 alin. (1)")).toBe(true);
    expect(a.points[0]?.notes?.length).toBe(2);
    expect(a.next_points).toBeUndefined();
  });

  it("finds the norms on one article of the Code", async () => {
    const a = await readPoints(documents(), points("norme-cod-fiscal", { article: "art. 25", notes: false }));
    expect(a.points.map((p) => p.number)).toEqual(["13", "14", "16^1"]);
    expect(a.points.every((p) => p.notes === undefined)).toBe(true);
  });

  it("reads every point and passage of a division, a passage without a number", async () => {
    const a = await readPoints(documents(), points(String(NORMS), { division: "titlul 8 > sectiunea a 17-a" }));
    expect(a.points.map((p) => `${p.kind}|${p.number ?? ""}|${p.position}`)).toEqual(["text||11", "point|135|12", "point|136|13"]);
    expect(a.points[0]).not.toHaveProperty("label");
  });

  it("refuses a number two titles share until the division says which", async () => {
    const error = await failure(readPoints(documents(), points("norme-cod-fiscal", { points: "1" })));
    expect(error?.kind).toBe("input");
    expect(error?.message).toContain('say which with division, e.g. "Titlul I"');
  });

  it("answers not found, saying what the act holds, when nothing asked for is there", async () => {
    const error = await failure(readPoints(documents(), points("norme-cod-fiscal", { division: "Titlul II", points: "99" })));
    expect(error?.kind).toBe("not_found");
    expect(error?.message).toContain("has no point 99 in Titlul II");
    expect(error?.message).toContain("12 numbered points");
    const fiscal = await failure(readPoints(documents(), points("cod-fiscal")));
    expect(fiscal?.kind).toBe("not_found");
    expect(fiscal?.message).toContain("it is written in 9 articles, which read_articles reads, and 6 annexes (read_annex)");
  });

  it("stops at the call's limit and says what to ask for next, which then reads the rest", async () => {
    const many = { ...norms, points: Array.from({ length: MAX_POINTS + 7 }, (_, ordinal) => ({ kind: "point" as const, number: String(ordinal + 1), label: `${ordinal + 1}.`, text: "Text.", notes: [], path: ["Titlul I"], ordinal })) };
    const first = await readPoints(staticDocuments(many), points("norme-cod-fiscal", { division: "Titlul I" }));
    expect(first).toMatchObject({ count: MAX_POINTS, truncated: true, next_points: `#${MAX_POINTS + 1}-#${MAX_POINTS + 7}` });
    expect(first.note).toContain(`Ask next for points "#${MAX_POINTS + 1}-#${MAX_POINTS + 7}"`);
    const rest = await readPoints(staticDocuments(many), points("norme-cod-fiscal", { division: "Titlul I", points: first.next_points }));
    expect(rest.points.map((p) => p.number)).toEqual(["51", "52", "53", "54", "55", "56", "57"]);
    expect(rest.truncated).toBe(false);
  });

  it("reads norms numbered by chapter", async () => {
    const a = await readPoints(documents(), points(String(BUDGET_NORMS), { division: "Capitolul I", points: "1.1-1.10" }));
    expect(a.points.map((p) => p.number)).toEqual(["1.1", "1.2", "1.10"]);
  });
});

describe("read_annex", () => {
  it("reads an annex of a title by its label, a table as Markdown", async () => {
    const a = await readAnnex(documents(), annex("norme-cod-fiscal", "Anexa nr. 6", { division: "Titlul VII" }));
    expect(a.annex).toEqual({ index: 1, label: "Anexa nr. 6", name: "la normele metodologice de aplicare a prevederilor titlului VII din Codul fiscal", path: ["Titlul VII"], chars: norms.annexes[0]?.text.length });
    expect(a).toMatchObject({ offset: 0, truncated: false });
    expect(a.text.split("\n")).toContain("| 1. | SEDIU |");
    expect(a.next_offset).toBeUndefined();
  });

  it("reads the Codul fiscal's excise annex by its number, and the preamble", async () => {
    const excise = await readAnnex(documents(), annex("cod-fiscal", "5"));
    expect(excise.annex).toMatchObject({ index: 5, label: "Anexa nr. 1", path: ["Titlul VIII"] });
    expect(excise.text.split("\n").filter((line) => line.includes(" | ")).length).toBeGreaterThan(3);
    const preamble = await readAnnex(documents(), annex(String(FISCAL), "preamble"));
    expect(preamble).toMatchObject({ annex: { index: 0, label: "Preamble", path: [], chars: 42 }, text: "Parlamentul României adoptă prezenta lege.", truncated: false });
  });

  it("pages a long annex, each page ending at a line, until the last", async () => {
    const lines = Array.from({ length: 3_000 }, (_, i) => `${i + 1}. | rând de tabel ${"x".repeat(40)}`);
    const long = { ...norms, annexes: [{ label: "Anexa nr. 1", name: "Mare", text: lines.join("\n"), notes: ["(la 01-01-2025, Anexa nr. 1 a fost modificată)"], path: [] }] };
    let offset = 0;
    let pages = 0;
    const seen: string[] = [];
    for (;;) {
      const page = await readAnnex(staticDocuments(long), annex("norme-cod-fiscal", "1", { offset }));
      expect(page.text.length).toBeLessThanOrEqual(MAX_ANNEX_CHARS);
      expect(page.notes === undefined).toBe(offset !== 0);
      seen.push(...page.text.split("\n"));
      pages++;
      if (page.next_offset === undefined) break;
      expect(page.truncated).toBe(true);
      expect(page.note).toContain(`offset ${page.next_offset}`);
      offset = page.next_offset;
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual(lines);
  });

  it("refuses an annex label several titles share, and an offset past the end", async () => {
    expect((await failure(readAnnex(documents(), annex("cod-fiscal", "Anexa nr. 1"))))?.kind).toBe("input");
    expect((await failure(readAnnex(documents(), annex("cod-fiscal", "1", { offset: 1_000_000 }))))?.kind).toBe("input");
  });
});

describe("what the other tools say about points and annexes", () => {
  it("act_outline lists each division's points, the annexes with their numbers and sizes, and says how to read them", async () => {
    const a = await actOutline(documents(), { act: "norme-cod-fiscal", asOf: undefined, fresh: undefined });
    expect(a).toMatchObject({ article_count: 0, point_count: 12, text_count: 1, annexes_total: 1 });
    expect(a).not.toHaveProperty("preamble");
    expect(a.outline.find((d) => d.label === "Titlul II")).toEqual({ kind: "title", label: "Titlul II", name: "Impozitul pe profit", depth: 0, point_count: 7, first_point: "1", last_point: "24" });
    expect(a.outline.find((d) => d.label === "Secţiunea a 5-a")).toMatchObject({ point_count: 3, first_point: "13", last_point: "16^1" });
    expect(a.annexes).toEqual([{ index: 1, label: "Anexa nr. 6", name: "la normele metodologice de aplicare a prevederilor titlului VII din Codul fiscal", path: ["Titlul VII"], chars: norms.annexes[0]?.text.length }]);
    expect(a.note).toContain("It is written in 12 numbered points (read_points");
  });

  it("act_outline shows a long preamble's start and says which tool reads it whole", async () => {
    const long = { ...norms, preamble: `Având în vedere ${"prevederile legii, ".repeat(40)}` };
    const a = await actOutline(staticDocuments(long), { act: "norme-cod-fiscal", asOf: undefined, fresh: undefined });
    expect(a.preamble?.endsWith(" …")).toBe(true);
    expect(a.preamble?.length).toBeLessThanOrEqual(302);
    expect(a.note).toContain('read_annex with annex "preamble"');
  });

  it("read_articles on an act without articles says what it has instead and which tools read it", async () => {
    const error = await failure(readArticles(documents(), { act: "norme-cod-fiscal", articles: "25", neighbours: false, notes: true, asOf: undefined, fresh: undefined }));
    expect(error?.kind).toBe("not_found");
    expect(error?.message).toContain("has no numbered articles. It is written in 12 numbered points (read_points");
    expect(error?.message).toContain("1 annexes (read_annex)");
  });
});

/**
 * The parts of an act that are not articles, on captured pages (scripts/capture-fixtures.ts): the Normele
 * metodologice of the Codul fiscal (numbered points under titles, chapters and sections), norms numbered by chapter
 * with lettered groups, and annexes; then choosing them and searching them.
 */
import { describe, expect, it } from "vitest";

import { parseDocument } from "../src/domain/page.js";
import {
  findAnnex,
  holdings,
  labelKey,
  pageOfText,
  parseDivisionPath,
  parsePointSpec,
  pointsByDivision,
  type PointQuery,
  selectPoints,
} from "../src/domain/parts.js";
import { appliesTo, articlesNamed, pointNumber } from "../src/domain/points.js";
import { fold, searchDocument } from "../src/domain/search.js";
import { ANNEX_WINDOW, searchableParts } from "../src/domain/searchParts.js";
import type { LegalDocument, Point } from "../src/domain/types.js";
import { failureOf, pageOf, parsedFixture } from "./support.js";

const norms = parsedFixture("norme-cod-fiscal-174823", 174823);
const budget = parsedFixture("norme-buget-305726", 305726);
const fiscal = parsedFixture("cod-fiscal-315385", 315385);
const procedure = parsedFixture("cod-procedura-fiscala-170007", 170007);

const pointAt = (doc: LegalDocument, title: string, number: string): Point => {
  const found = doc.points.find((point) => point.path[0] === title && point.number === number);
  if (found === undefined) throw new Error(`no point ${number} in ${title}`);
  return found;
};

const query = (parts: Partial<PointQuery>): PointQuery => ({ division: [], spec: undefined, article: undefined, ...parts });
const roomy = { maxPoints: 50, maxChars: 60_000, notes: false };

describe("the points of the Normele metodologice", () => {
  it("reads every point, in order, with the divisions that hold it, and no article", () => {
    expect(norms.articles).toEqual([]);
    expect(norms.points.map((point) => `${point.path[0]}|${point.number || "text"}`)).toEqual([
      "Titlul I|1",
      "Titlul I|4",
      "Titlul I|6",
      "Titlul II|1",
      "Titlul II|4^1",
      "Titlul II|13",
      "Titlul II|14",
      "Titlul II|16^1",
      "Titlul II|19",
      "Titlul II|24",
      "Titlul VIII|text",
      "Titlul VIII|135",
      "Titlul VIII|136",
    ]);
    expect(norms.points.map((point) => point.ordinal)).toEqual(norms.points.map((_, index) => index));
    expect(pointAt(norms, "Titlul II", "13")).toMatchObject({ kind: "point", label: "13.", path: ["Titlul II", "Capitolul II", "Secţiunea a 5-a"] });
  });

  it("keeps a point's text without its number, formatted as an article's", () => {
    const point = pointAt(norms, "Titlul II", "13");
    const lines = point.text.split("\n");
    expect(lines[0]).toBe("(1) În aplicarea prevederilor art. 25 alin. (1) din Codul fiscal, sunt cheltuieli efectuate în scopul desfășurării activității economice, fără a se limita la acestea, următoarele:");
    expect(lines[1]).toMatch(/^ {2}a\) cheltuielile de reclamă și publicitate/);
    expect(point.notes.some((note) => note.startsWith("(la 25-05-2018, Litera i) din Punctul 13."))).toBe(true);
    expect(point.text).not.toContain("(la ");
  });

  it("gives a point the paragraphs that follow it as siblings", () => {
    // "1." has an empty body; its paragraphs (1) to (5) follow it in the section.
    const first = pointAt(norms, "Titlul I", "1");
    expect(first.text.split("\n").map((line) => line.slice(0, 3))).toEqual(["(1)", "(2)", "(3)", "(4)", "(5)"]);
    // A plain S_PAR after "19." is its second paragraph.
    expect(pointAt(norms, "Titlul II", "19").text).toContain("În cazul în care rezerva legală este utilizată pentru acoperirea pierderilor");
  });

  it("gives an annotation after a point to that point, and one before it to the point that follows", () => {
    expect(pointAt(norms, "Titlul II", "4^1").notes.some((note) => note.includes("Capitolul I , Titlul II a fost completat"))).toBe(true);
    const abrogated = pointAt(norms, "Titlul II", "24");
    expect(abrogated.text).toBe("Abrogat.");
    expect(abrogated.notes.some((note) => note.includes("Sectiunea a 7-a din Capitolul II , Titlul II a fost abrogată"))).toBe(true);
  });

  it("keeps an unmarked heading between points as a text of its own", () => {
    const heading = norms.points.find((point) => point.kind === "text");
    expect(heading).toMatchObject({ number: "", label: "", text: "Achiziții realizate de persoane fizice", path: ["Titlul VIII", "Capitolul I", "Secţiunea a 17-a"] });
    expect(heading?.notes[0]).toMatch(/^\(la 06-03-2023, Titlul Subsecțiunii 1/);
  });

  it("reads the provision a point applies from its opening words", () => {
    expect(appliesTo(pointAt(norms, "Titlul II", "13"))).toBe("art. 25 alin. (1) din Codul fiscal");
    expect(appliesTo(pointAt(norms, "Titlul II", "16^1"))).toBe("art. 25 alin. (3) lit. n) din Codul fiscal");
    expect(appliesTo(pointAt(norms, "Titlul I", "1"))).toBe("art. 7 pct. 3 din Legea nr. 227/2015 privind Codul fiscal");
    expect(appliesTo(pointAt(norms, "Titlul II", "24"))).toBeUndefined();
    expect(appliesTo({ text: "Intră sub incidența art. 18 din Codul fiscal contribuabilii care desfășoară activități de natura barurilor de noapte, cluburilor" })).toBe(
      "art. 18 din Codul fiscal contribuabilii care desfășoară activități de natura …",
    );
    expect(appliesTo({ text: "Exemplu de calcul, în aplicarea art. 28 alin. (7) din Codul fiscal. Pentru un mijloc fix se dau" })).toBe("art. 28 alin. (7) din Codul fiscal");
    expect(articlesNamed("art. 414 și art. 414^1 alin. (2), articolul 25¹")).toEqual(["414", "414^1", "25^1"]);
  });

  it("reads norms numbered by chapter, with points grouped under lettered headings", () => {
    expect(budget.points.map((point) => `${point.path.join(" > ")}|${point.number}`)).toEqual(["Capitolul I|1.1", "Capitolul I|1.2", "Capitolul I|1.10", "Capitolul II > A.|2.1", "Capitolul II > B.|2.4"]);
    expect(budget.outline.map((division) => `${division.kind}|${division.label}|${division.depth}`)).toEqual(["chapter|Capitolul I|0", "chapter|Capitolul II|0", "subsection|A.|1", "subsection|B.|1"]);
    expect(budget.outline[2]?.name).toMatch(/^Deschiderea de credite bugetare din bugetul de stat/);
  });

  it("keeps no text outside the articles of an act written in articles", () => {
    expect(fiscal.points).toEqual([]);
    expect(procedure.points).toEqual([]);
  });

  it("reads a decision's numbered paragraphs and the text between them, the start as its preamble", () => {
    const decision = parseDocument(
      pageOf(
        '<span class="S_PAR">Judecători: ...</span>' +
          '<span class="S_PCT"><span class="S_PCT_TTL">1.</span><span class="S_PCT_BDY">Pe rol se află excepția.</span></span>' +
          '<span class="A_ELEMENT_CENTER"><span class="A_PAR">CURTEA,</span></span><span class="S_PAR">constată următoarele:</span>' +
          '<span class="S_PCT"><span class="S_PCT_TTL">2.</span><span class="S_PCT_BDY">Excepția a fost ridicată.</span></span>' +
          '<span class="A_ELEMENT_CENTER"><span class="A_PAR">DECIDE:</span></span><span class="S_PAR">Respinge excepția.</span><span class="S_PAR">----</span>',
        "DECIZIA nr. 1 din 2020",
      ),
      1,
    );
    expect(decision.preamble).toBe("Judecători: ...");
    expect(decision.points.map((point) => `${point.kind}|${point.number}|${point.text.replace(/\n/g, " / ")}`)).toEqual([
      "point|1|Pe rol se află excepția.",
      "text||CURTEA, / constată următoarele:",
      "point|2|Excepția a fost ridicată.",
      "text||DECIDE: / Respinge excepția. / ----",
    ]);
  });
});

describe("point numbers, division labels and requests", () => {
  it("reads a point's number however it is written", () => {
    expect(["13", "13.", "pct. 13", "Punctul 13", "5^1.", "5 ^ 1", "5¹", "1.1.", "1.10", "IV.", "007"].map(pointNumber)).toEqual(["13", "13", "13", "13", "5^1", "5^1", "5^1", "1.1", "1.10", "IV", "7"]);
    expect(["", "a)", "(2)", "13a", "Titlul II"].map(pointNumber)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("matches a division's label however it is written", () => {
    expect(labelKey("Secţiunea a 5-a")).toBe(labelKey("sectiunea 5"));
    expect(labelKey("Titlul II")).toBe(labelKey("titlul 2"));
    expect(labelKey("Anexa nr. 1")).toBe(labelKey("anexa 1"));
    expect(labelKey("Capitolul III^1")).toBe("capitolul 3^1");
    expect(parseDivisionPath("Titlul II > Capitolul II / Secțiunea a 5-a")).toEqual(["titlul 2", "capitolul 2", "sectiunea 5"]);
    expect(failureOf(() => parseDivisionPath(" > ")).kind).toBe("input");
  });

  it("parses numbers, ranges and positions, and refuses anything else", () => {
    expect(parsePointSpec("13-18, 5^1; #40, 1.1-1.10")).toEqual([
      { kind: "range", from: { kind: "number", number: "13" }, to: { kind: "number", number: "18" } },
      { kind: "one", ref: { kind: "number", number: "5^1" } },
      { kind: "one", ref: { kind: "position", position: 40 } },
      { kind: "range", from: { kind: "number", number: "1.1" }, to: { kind: "number", number: "1.10" } },
    ]);
    expect(failureOf(() => parsePointSpec("13,,14")).kind).toBe("input");
    expect(failureOf(() => parsePointSpec("lit. a)")).message).toContain("not a point number");
    expect(failureOf(() => parsePointSpec("1-2-3")).kind).toBe("input");
  });
});

describe("choosing points", () => {
  it("finds a point by its number inside the division that numbers it", () => {
    const chosen = selectPoints(norms, query({ division: parseDivisionPath("Titlul II"), spec: parsePointSpec("13") }), roomy);
    expect(chosen.picked.map((p) => p.point.number)).toEqual(["13"]);
    expect(chosen.picked[0]?.appliesTo).toBe("art. 25 alin. (1) din Codul fiscal");
    expect(chosen).toMatchObject({ missing: [], truncated: false, next: undefined });
  });

  it("refuses a number that two divisions share, naming them", () => {
    const error = failureOf(() => selectPoints(norms, query({ spec: parsePointSpec("1") }), roomy));
    expect(error.kind).toBe("input");
    expect(error.message).toContain("point 1 is in 2 divisions");
    expect(error.message).toContain("Titlul I > Capitolul I > Secţiunea 1");
    expect(error.message).toContain("Titlul II > Capitolul I > Secţiunea 1");
  });

  it("takes a range by position, inside the division, and a skipped number is no gap", () => {
    const chosen = selectPoints(norms, query({ division: parseDivisionPath("titlul 2"), spec: parsePointSpec("13-19") }), roomy);
    expect(chosen.picked.map((p) => p.point.number)).toEqual(["13", "14", "16^1", "19"]);
    expect(failureOf(() => selectPoints(norms, query({ division: parseDivisionPath("Titlul II"), spec: parsePointSpec("19-13") }), roomy)).message).toContain("runs backwards");
  });

  it("reads every point and text of a division, and positions anywhere in the act", () => {
    const section = selectPoints(norms, query({ division: parseDivisionPath("Titlul VIII > Secţiunea a 17-a") }), roomy);
    expect(section.picked.map((p) => `${p.point.kind}|${p.point.number}`)).toEqual(["text|", "point|135", "point|136"]);
    const byPosition = selectPoints(norms, query({ spec: parsePointSpec("#11, #1") }), roomy);
    expect(byPosition.picked.map((p) => p.point.ordinal)).toEqual([0, 10]);
  });

  it("keeps the points that apply one article", () => {
    const onArticle25 = selectPoints(norms, query({ article: "25" }), roomy);
    expect(onArticle25.picked.map((p) => p.point.number)).toEqual(["13", "14", "16^1"]);
    expect(selectPoints(norms, query({ article: "18^1" }), roomy).picked.map((p) => p.point.number)).toEqual(["4^1"]);
  });

  it("lists what it did not find, and finds nothing in a division that does not exist", () => {
    const chosen = selectPoints(norms, query({ division: parseDivisionPath("Titlul II"), spec: parsePointSpec("13, 99, #500") }), roomy);
    expect(chosen.picked.map((p) => p.point.number)).toEqual(["13"]);
    expect(chosen.missing).toEqual(["99", "#500"]);
    expect(selectPoints(norms, query({ division: parseDivisionPath("Titlul XX") }), roomy).picked).toEqual([]);
  });

  it("stops at the limits, cuts a point that alone is too long, and says what to ask next as positions", () => {
    const byCount = selectPoints(norms, query({ division: parseDivisionPath("Titlul II") }), { maxPoints: 2, maxChars: 60_000, notes: false });
    expect(byCount.picked.map((p) => p.point.number)).toEqual(["1", "4^1"]);
    expect(byCount).toMatchObject({ truncated: true, next: "#6-#10" });
    const long = pointAt(norms, "Titlul II", "13");
    const cut = selectPoints(norms, query({ division: parseDivisionPath("Titlul II"), spec: parsePointSpec("13-14") }), { maxPoints: 50, maxChars: 500, notes: false });
    expect(cut.picked).toHaveLength(1);
    expect(cut.picked[0]?.cut).toBe(true);
    expect(cut.picked[0]?.point.text.length).toBeLessThanOrEqual(500);
    expect(long.text.startsWith(cut.picked[0]?.point.text ?? "x")).toBe(true);
    // The cut point is done: asking again would cut it at the same place (export_act reads its rest).
    expect(cut.next).toBe("#7");
  });

  it("counts a point's notes against the limit when they are sent, as read_articles does", () => {
    const noted = norms.points.find((point) => point.notes.length > 0 && point.notes.join("").length > 20);
    if (noted === undefined) throw new Error("the norms have a point with notes");
    const spec = query({ spec: parsePointSpec(`#${noted.ordinal + 1}`) });
    const room = noted.text.length + 5;
    expect(selectPoints(norms, spec, { maxPoints: 50, maxChars: room, notes: false }).picked[0]?.cut).toBe(false);
    const counted = selectPoints(norms, spec, { maxPoints: 50, maxChars: room, notes: true }).picked[0];
    expect(counted?.cut).toBe(true);
    expect(counted?.point.text).toBe(noted.text);
    expect(counted?.point.notes.length ?? 0).toBeLessThan(noted.notes.length);
  });

  it("counts each division's points by the labels around it", () => {
    const counts = pointsByDivision(norms.outline, norms.points);
    const row = (label: string, parent: string) => {
      const index = norms.outline.findIndex((division, at) => division.label === label && norms.outline.slice(0, at).some((d) => d.label === parent));
      return counts[index];
    };
    expect(counts[norms.outline.findIndex((d) => d.label === "Titlul II")]).toEqual({ count: 7, first: "1", last: "24" });
    expect(row("Capitolul I", "Titlul II")).toEqual({ count: 2, first: "1", last: "4^1" });
    expect(row("Capitolul I", "Titlul I")).toEqual({ count: 1, first: "1", last: "1" });
    expect(counts[norms.outline.findIndex((d) => d.label === "Anexa nr. 6")]).toBeUndefined();
  });

  it("says what an act holds instead of articles", () => {
    expect(holdings(norms)).toBe(
      "It is written in 12 numbered points (read_points reads them by division and number, act_outline lists each division's), 1 passages of text outside any point (read_points reads them by position), 1 annexes (read_annex).",
    );
    expect(holdings(fiscal)).toBe("It is written in 6 annexes (read_annex).");
  });
});

describe("annexes", () => {
  it("keeps each annex's divisions and notes", () => {
    expect(norms.annexes.map((annex) => `${annex.path.join(" > ")}|${annex.label}`)).toEqual(["Titlul VII|Anexa nr. 6"]);
    expect(fiscal.annexes.map((annex) => annex.path.join(" > "))).toEqual(["Titlul II", "Titlul II", "Titlul VII > Capitolul XV", "Titlul VII", "Titlul VIII", "Titlul VIII"]);
    expect(procedure.annexes[1]?.notes.length).toBeGreaterThan(0);
  });

  it("reads a table as a Markdown table, one row a line", () => {
    const lines = norms.annexes[0]?.text.split("\n") ?? [];
    expect(lines[0]).toBe("CRITERII");
    expect(lines.filter((line) => line.startsWith("| ")).length).toBeGreaterThan(5);
    expect(lines).toContain("| 1. | SEDIU |");
    expect(lines[lines.indexOf("| 1. | SEDIU |") + 1]).toBe("| --- | --- |");
  });

  it("finds an annex by its number, its label inside a division, or the preamble", () => {
    expect(findAnnex(fiscal, "5", []).annex.path).toEqual(["Titlul VIII"]);
    expect(findAnnex(fiscal, "anexa 1", parseDivisionPath("Titlul VIII"))).toMatchObject({ index: 5, annex: { label: "Anexa nr. 1" } });
    expect(findAnnex(fiscal, "Preambul", [])).toMatchObject({ index: 0, annex: { text: "Parlamentul României adoptă prezenta lege." } });
    const shared = failureOf(() => findAnnex(fiscal, "Anexa nr. 1", []));
    expect(shared.kind).toBe("input");
    expect(shared.message).toContain("3 annexes are labelled");
    expect(failureOf(() => findAnnex(fiscal, "9", [])).message).toContain("ask for 1 to 6");
    expect(failureOf(() => findAnnex(fiscal, "Anexa nr. 9", [])).kind).toBe("not_found");
    expect(failureOf(() => findAnnex(norms, "preamble", [])).kind).toBe("not_found");
  });

  it("pages a long text at lines, and cuts inside a line only when it alone is too long", () => {
    const text = ["aaaa", "bbbb", "cccc"].join("\n");
    expect(pageOfText(text, 0, 9)).toEqual({ text: "aaaa\nbbbb", offset: 0, next: 10 });
    expect(pageOfText(text, 10, 9)).toEqual({ text: "cccc", offset: 10, next: undefined });
    expect(pageOfText("x".repeat(25), 0, 10)).toEqual({ text: "x".repeat(10), offset: 0, next: 10 });
    expect(pageOfText("x".repeat(25), 20, 10)).toEqual({ text: "x".repeat(5), offset: 20, next: undefined });
    expect(failureOf(() => pageOfText(text, 14, 9)).kind).toBe("input");
    expect(pageOfText("", 0, 9)).toEqual({ text: "", offset: 0, next: undefined });
  });
});

describe("searching what is not an article", () => {
  const search = (doc: LegalDocument, words: string, limit: number) => searchDocument(doc, words, limit).hits;

  it("finds points by every word of the query, diacritics ignored, with their place and an excerpt", () => {
    const hits = search(norms, "cheltuieli reclama publicitate", 5);
    expect(hits[0]?.place).toMatchObject({ kind: "point", number: "13", position: 6, path: ["Titlul II", "Capitolul II", "Secţiunea a 5-a"] });
    expect(hits[0]?.excerpt).toContain("reclamă");
    expect(search(norms, "cuvantcareniciodatanuapare", 5)).toEqual([]);
  });

  it("finds an annex window and names the offset read_annex takes", () => {
    const hits = search(norms, "sediul profesional al avocatului", 10);
    const annex = hits.find((hit) => hit.place.kind === "annex");
    expect(annex?.place).toMatchObject({ kind: "annex", annex: 1, label: "Anexa nr. 6", path: ["Titlul VII"] });
    const offset = annex?.place.kind === "annex" ? annex.place.offset : -1;
    expect(fold(norms.annexes[0]?.text.slice(offset, offset + ANNEX_WINDOW) ?? "")).toContain("sediul profesional al avocatului");
  });

  it("cuts an annex into windows of whole lines, each starting where its offset says", () => {
    const long = { ...norms, articles: [], points: [], annexes: [{ label: "Anexa", name: "", notes: [], path: [], text: Array.from({ length: 400 }, (_, i) => `rândul ${i} ${"x".repeat(40)}`).join("\n") }] };
    const windows = searchableParts(long);
    expect(windows.length).toBeGreaterThan(5);
    for (const window of windows) {
      if (window.place.kind !== "annex") throw new Error("expected annex windows");
      expect(long.annexes[0]?.text.slice(window.place.offset, window.place.offset + window.text.length)).toBe(window.text);
      expect(window.text.length).toBeLessThanOrEqual(ANNEX_WINDOW + 60);
    }
    // One hit per annex, however many windows match.
    expect(search(long, "randul", 10)).toHaveLength(1);
  });

  it("ranks points and articles in one index: a query only the norms answer returns points, an article query still finds articles", () => {
    const mixed = { ...norms, articles: fiscal.articles };
    const pointsOnly = search(mixed, "cheltuieli reclama publicitate", 10);
    expect(pointsOnly.some((hit) => hit.place.kind === "point")).toBe(true);
    const residence = search(mixed, "persoana juridica straina locul conducerii efective", 5);
    expect(residence[0]?.place).toMatchObject({ kind: "article", number: "8^1" });
  });
});

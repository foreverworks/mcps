import { describe, expect, it } from "vitest";

import { fold, searchDocument } from "../src/domain/search.js";
import { documentOf, failureOf, parsedFixture } from "./support.js";

describe("fold", () => {
  it("lower-cases and removes diacritics", () => {
    expect(fold("Răspunderea Contravențională")).toBe("raspunderea contraventionala");
    expect(fold("ÎNCHEIERE, ȘI ÂNTÂI")).toBe("incheiere, si antai");
  });

  it("treats the cedilla and the comma forms of ș and ț alike", () => {
    expect(fold("ş ș Ş Ș ţ ț Ţ Ț")).toBe("s s s s t t t t");
    expect(fold("Preşedintele şi ţara")).toBe(fold("Președintele și țara"));
    expect(fold("Preşedintele")).toBe("presedintele");
  });

  it("reads a letter written as a base letter and a combining mark like the one letter", () => {
    expect(fold("şi țara")).toBe("si tara");
    expect(fold("ă")).toBe("a");
  });

  it("collapses whitespace of every kind and trims", () => {
    expect(fold("  un \n\t text cu   spații  ")).toBe("un text cu spatii");
    expect(fold("")).toBe("");
    expect(fold(" \n ")).toBe("");
  });

  it("keeps digits and the marks that are not diacritics", () => {
    expect(fold("Art. 6^1 alin. (2)")).toBe("art. 6^1 alin. (2)");
  });
});

describe("searchDocument over a real act", () => {
  const fiscal = parsedFixture("cod-fiscal-315385", 315385);

  it("finds the articles that hold every word, in the text, whatever the diacritics and case", () => {
    const hits = searchDocument(fiscal, "PERSOANA JURIDICA STRAINA", 10);
    expect(hits.map((hit) => hit.number)).toEqual(["8^1"]);
    expect(hits[0]).toMatchObject({ label: "Articolul 8^1", heading: "Locul conducerii efective în România al unei persoane juridice străine", path: ["Titlul I", "Capitolul III"] });
  });

  it("finds a word that only an amendment note holds", () => {
    expect(searchDocument(fiscal, "ORDONANȚA DE URGENȚĂ nr. 156", 10).map((hit) => hit.number)).toContain("138^1");
  });

  it("is empty when no article holds every word", () => {
    expect(searchDocument(fiscal, "impozit zmeura", 10)).toEqual([]);
  });

  it("answers at most `limit` hits", () => {
    expect(searchDocument(fiscal, "prezentul", 2)).toHaveLength(2);
    expect(searchDocument(fiscal, "prezentul", 0)).toEqual([]);
  });

  it("gives every hit an excerpt that holds the query word, around 300 characters", () => {
    for (const hit of searchDocument(fiscal, "contribuabilii", 20)) {
      expect(fold(hit.excerpt)).toContain("contribuabilii");
      expect(hit.excerpt.length).toBeLessThanOrEqual(420);
    }
  });
});

describe("ranking", () => {
  it("puts an article with the word in its heading before one with it in the text, and both before document order", () => {
    const doc = documentOf([
      { number: "1", heading: "Alte dispoziții", text: "Se aplică pentru impozit." },
      { number: "2", heading: "Impozitul pe profit", text: "Textul nu are cuvântul." },
      { number: "3", heading: "Definiții", text: "Impozit, impozit, impozit." },
    ]);
    expect(searchDocument(doc, "impozit", 10).map((hit) => hit.number)).toEqual(["2", "3", "1"]);
  });

  it("prefers the article where the words stand close to each other", () => {
    const far = `taxa ${"cuvânt ".repeat(40)} timbru`;
    const doc = documentOf([
      { number: "1", text: far },
      { number: "2", text: "taxa de timbru" },
      { number: "3", text: `taxa ${"cuvânt ".repeat(40)} taxa ${"cuvânt ".repeat(40)} timbru` },
    ]);
    const hits = searchDocument(doc, "taxa timbru", 10);
    expect(hits[0]?.number).toBe("2");
    // The two others are as far apart; the one that says "taxa" twice scores a little more.
    expect(hits.map((hit) => hit.number).slice(1)).toEqual(["3", "1"]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });

  it("breaks a tie by document order", () => {
    const doc = documentOf([
      { number: "5", text: "plata se face" },
      { number: "6", text: "plata se face" },
      { number: "7", text: "plata se face" },
    ]);
    const hits = searchDocument(doc, "plata", 10);
    expect(hits.map((hit) => hit.number)).toEqual(["5", "6", "7"]);
    expect(new Set(hits.map((hit) => hit.score)).size).toBe(1);
  });

  it("counts a word that only a note holds, below a word in the text", () => {
    const doc = documentOf([
      { number: "1", text: "nimic", notes: ["Se modifică termenul de plată."] },
      { number: "2", text: "termenul de plată" },
    ]);
    expect(searchDocument(doc, "termenul", 10).map((hit) => hit.number)).toEqual(["2", "1"]);
  });

  it("scores the same article the same on every call", () => {
    const doc = documentOf([{ number: "1", heading: "Taxa", text: "taxa de timbru și taxa locală" }]);
    expect(searchDocument(doc, "taxa timbru", 5)).toEqual(searchDocument(doc, "taxa timbru", 5));
  });
});

describe("matching", () => {
  it("matches a word inside a longer one, for the endings of Romanian", () => {
    const doc = documentOf([{ number: "1", text: "Impozitele locale se plătesc." }]);
    expect(searchDocument(doc, "impozit", 5)).toHaveLength(1);
  });

  it("matches the cedilla and the comma forms of a letter with each other, in the act and in the query", () => {
    const doc = documentOf([{ number: "1", heading: "Preşedintele", text: "Președintele țării şi ţara." }]);
    for (const query of ["președintele", "preşedintele", "PRESEDINTELE", "ţara țara", "și"]) expect(searchDocument(doc, query, 5)).toHaveLength(1);
  });

  it("ignores the marks that surround a query word", () => {
    const doc = documentOf([{ number: "1", text: "se aplică impozit, taxe și (contribuții)." }]);
    expect(searchDocument(doc, "\"impozit\" (contribuții).", 5)).toHaveLength(1);
  });

  it("repeats nothing for a word asked twice", () => {
    const doc = documentOf([{ number: "1", text: "plata plata" }]);
    expect(searchDocument(doc, "plata plata PLATA", 5)[0]!.score).toBe(searchDocument(doc, "plata", 5)[0]!.score);
  });

  it("fails with an input error on a query with no word", () => {
    const doc = documentOf([{ number: "1", text: "x" }]);
    for (const query of ["", "   ", "()", "\"\" ..."]) expect(failureOf(() => searchDocument(doc, query, 5))).toMatchObject({ kind: "input" });
  });
});

describe("excerpts", () => {
  const filler = (count: number, word = "umplutură") => Array.from({ length: count }, () => word).join(" ");

  it("is the whole text when it is short", () => {
    const doc = documentOf([{ number: "1", text: "Taxa se plătește lunar." }]);
    expect(searchDocument(doc, "taxa", 5)[0]?.excerpt).toBe("Taxa se plătește lunar.");
  });

  it("centres on the first match, about 300 characters, cut between words, with an ellipsis where it was cut", () => {
    const text = `${filler(80)} taxa de timbru ${filler(80)}`;
    const [hit] = searchDocument(documentOf([{ number: "1", text }]), "timbru", 5);
    const excerpt = hit?.excerpt ?? "";
    expect(excerpt.startsWith("… ")).toBe(true);
    expect(excerpt.endsWith(" …")).toBe(true);
    expect(excerpt).toContain("taxa de timbru");
    const body = excerpt.slice(2, -2);
    expect(body.length).toBeGreaterThanOrEqual(280);
    expect(body.length).toBeLessThanOrEqual(380);
    for (const word of body.split(" ")) expect(["umplutură", "taxa", "de", "timbru"]).toContain(word);
  });

  it("starts at the beginning of the text, with no leading ellipsis, when the match is near it", () => {
    const text = `taxa ${filler(100)}`;
    const excerpt = searchDocument(documentOf([{ number: "1", text }]), "taxa", 5)[0]?.excerpt ?? "";
    expect(excerpt.startsWith("taxa umplutură")).toBe(true);
    expect(excerpt.endsWith(" …")).toBe(true);
  });

  it("keeps the original letters and puts the lines of the text on one line", () => {
    const text = `${filler(60)}\n(2) Președintele țării\n(3) altceva ${filler(60)}`;
    const excerpt = searchDocument(documentOf([{ number: "1", text }]), "presedintele", 5)[0]?.excerpt ?? "";
    expect(excerpt).toContain("(2) Președintele țării (3) altceva");
    expect(excerpt).not.toContain("\n");
  });

  it("finds the match in text whose letters are written as base letter and mark", () => {
    const text = `${filler(60)} şedință ${filler(60)}`;
    const excerpt = searchDocument(documentOf([{ number: "1", text }]), "sedinta", 5)[0]?.excerpt ?? "";
    expect(excerpt).toContain("şedință");
  });

  it("falls back to a note when the text has no word, and to the start of the text for a heading-only hit", () => {
    const doc = documentOf([
      { number: "1", text: "Nimic aici.", notes: ["Prin decizia nr. 5 s-a modificat termenul."] },
      { number: "2", heading: "Termenul", text: "Textul începe aici." },
    ]);
    const hits = searchDocument(doc, "termenul", 5);
    expect(hits.find((hit) => hit.number === "1")?.excerpt).toContain("s-a modificat termenul");
    expect(hits.find((hit) => hit.number === "2")?.excerpt).toBe("Textul începe aici.");
  });
});

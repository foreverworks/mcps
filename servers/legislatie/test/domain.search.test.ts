import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { fold, type Hit, searchDocument, stem } from "../src/domain/search.js";
import type { LegalDocument } from "../src/domain/types.js";
import { documentOf, failureOf, parsedFixture } from "./support.js";

/** The hits with their place's fields on top (number, heading ...), as the article tests read them. */
const flat = (hits: readonly Hit[]) => hits.map((hit) => ({ ...hit, ...(hit.place.kind === "article" ? hit.place : { number: undefined }) }));
const search = (doc: LegalDocument, query: string, limit: number) => flat(searchDocument(doc, query, limit).hits);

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
    const hits = search(fiscal, "PERSOANA JURIDICA STRAINA", 10);
    // Two annexes of the code hold the words too; they rank after the article.
    expect(hits.map((hit) => hit.place.kind === "article" ? hit.number : hit.place.kind)).toEqual(["8^1", "annex", "annex"]);
    expect(hits[0]).toMatchObject({ label: "Articolul 8^1", heading: "Locul conducerii efective în România al unei persoane juridice străine", path: ["Titlul I", "Capitolul III"] });
  });

  it("finds a word that only an amendment note holds", () => {
    expect(search(fiscal, "ORDONANȚA DE URGENȚĂ nr. 156", 10).map((hit) => hit.number)).toContain("138^1");
  });

  it("is empty when no article holds every word of a short query", () => {
    expect(searchDocument(fiscal, "impozit zmeura", 10)).toEqual({ hits: [], partial: false });
  });

  it("answers at most `limit` hits", () => {
    expect(search(fiscal, "prezentul", 2)).toHaveLength(2);
    expect(search(fiscal, "prezentul", 0)).toEqual([]);
  });

  it("gives every hit an excerpt that holds a form of the query word, around 300 characters", () => {
    for (const hit of search(fiscal, "contribuabilii", 20)) {
      expect(fold(hit.excerpt)).toContain("contribuabil");
      expect(hit.excerpt.length).toBeLessThanOrEqual(420);
    }
  });
});

describe("ranking", () => {
  it("puts an article with the word in its heading and its text before one with it in the text alone", () => {
    const doc = documentOf([
      { number: "1", heading: "Alte dispoziții", text: "Se aplică pentru impozit." },
      { number: "2", heading: "Impozitul pe profit", text: "Se aplică pentru impozit." },
      { number: "3", heading: "Definiții", text: "Textul nu are cuvântul." },
    ]);
    expect(search(doc, "impozit", 10).map((hit) => hit.number)).toEqual(["2", "1"]);
  });

  it("prefers the article where the words stand close to each other", () => {
    const far = `taxa ${"cuvânt ".repeat(40)} timbru`;
    const doc = documentOf([
      { number: "1", text: far },
      { number: "2", text: "taxa de timbru" },
      { number: "3", text: `taxa ${"cuvânt ".repeat(40)} taxa ${"cuvânt ".repeat(40)} timbru` },
    ]);
    const hits = search(doc, "taxa timbru", 10);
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
    const hits = search(doc, "plata", 10);
    expect(hits.map((hit) => hit.number)).toEqual(["5", "6", "7"]);
    expect(new Set(hits.map((hit) => hit.score)).size).toBe(1);
  });

  it("counts a word that only a note holds, below a word in the text", () => {
    const doc = documentOf([
      { number: "1", text: "nimic", notes: ["Se modifică termenul de plată."] },
      { number: "2", text: "termenul de plată" },
    ]);
    expect(search(doc, "termenul", 10).map((hit) => hit.number)).toEqual(["2", "1"]);
  });

  it("scores the same article the same on every call", () => {
    const doc = documentOf([{ number: "1", heading: "Taxa", text: "taxa de timbru și taxa locală" }]);
    expect(search(doc, "taxa timbru", 5)).toEqual(search(doc, "taxa timbru", 5));
  });
});

describe("matching", () => {
  it("matches a word inside a longer one, for the endings of Romanian", () => {
    const doc = documentOf([{ number: "1", text: "Impozitele locale se plătesc." }]);
    expect(search(doc, "impozit", 5)).toHaveLength(1);
  });

  it("matches the cedilla and the comma forms of a letter with each other, in the act and in the query", () => {
    const doc = documentOf([{ number: "1", heading: "Preşedintele", text: "Președintele țării şi ţara." }]);
    for (const query of ["președintele", "preşedintele", "PRESEDINTELE", "ţara țara", "și"]) expect(search(doc, query, 5)).toHaveLength(1);
  });

  it("ignores the marks that surround a query word", () => {
    const doc = documentOf([{ number: "1", text: "se aplică impozit, taxe și (contribuții)." }]);
    expect(search(doc, "\"impozit\" (contribuții).", 5)).toHaveLength(1);
  });

  it("repeats nothing for a word asked twice", () => {
    const doc = documentOf([{ number: "1", text: "plata plata" }]);
    expect(search(doc, "plata plata PLATA", 5)[0]!.score).toBe(search(doc, "plata", 5)[0]!.score);
  });

  it("fails with an input error on a query with no word", () => {
    const doc = documentOf([{ number: "1", text: "x" }]);
    for (const query of ["", "   ", "()", "\"\" ..."]) expect(failureOf(() => search(doc, query, 5))).toMatchObject({ kind: "input" });
  });
});

describe("excerpts", () => {
  const filler = (count: number, word = "umplutură") => Array.from({ length: count }, () => word).join(" ");

  it("is the whole text when it is short", () => {
    const doc = documentOf([{ number: "1", text: "Taxa se plătește lunar." }]);
    expect(search(doc, "taxa", 5)[0]?.excerpt).toBe("Taxa se plătește lunar.");
  });

  it("centres on the first match, about 300 characters, cut between words, with an ellipsis where it was cut", () => {
    const text = `${filler(80)} taxa de timbru ${filler(80)}`;
    const [hit] = search(documentOf([{ number: "1", text }]), "timbru", 5);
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
    const excerpt = search(documentOf([{ number: "1", text }]), "taxa", 5)[0]?.excerpt ?? "";
    expect(excerpt.startsWith("taxa umplutură")).toBe(true);
    expect(excerpt.endsWith(" …")).toBe(true);
  });

  it("keeps the original letters and puts the lines of the text on one line", () => {
    const text = `${filler(60)}\n(2) Președintele țării\n(3) altceva ${filler(60)}`;
    const excerpt = search(documentOf([{ number: "1", text }]), "presedintele", 5)[0]?.excerpt ?? "";
    expect(excerpt).toContain("(2) Președintele țării (3) altceva");
    expect(excerpt).not.toContain("\n");
  });

  it("finds the match in text whose letters are written as base letter and mark", () => {
    const text = `${filler(60)} şedință ${filler(60)}`;
    const excerpt = search(documentOf([{ number: "1", text }]), "sedinta", 5)[0]?.excerpt ?? "";
    expect(excerpt).toContain("şedință");
  });

  it("falls back to a note when the text has no word, and to the start of the text for a heading-only hit", () => {
    const doc = documentOf([
      { number: "1", text: "Nimic aici.", notes: ["Prin decizia nr. 5 s-a modificat termenul."] },
      { number: "2", heading: "Termenul", text: "Textul începe aici." },
    ]);
    const hits = search(doc, "termenul", 5);
    expect(hits.find((hit) => hit.number === "1")?.excerpt).toContain("s-a modificat termenul");
    expect(hits.find((hit) => hit.number === "2")?.excerpt).toBe("Textul începe aici.");
  });
});

/** Articles of the Codul fiscal's Title VII (VAT), consolidation of 2026-10-25, text verbatim from the portal (see the file's `source`). */
const vatTitle = (): LegalDocument => {
  const file = JSON.parse(readFileSync(new URL("./fixtures/cod-fiscal-tva-articles.json", import.meta.url), "utf8")) as {
    readonly articles: readonly { readonly number: string; readonly heading: string; readonly path: readonly string[]; readonly text: string }[];
  };
  return documentOf(file.articles);
};

const numbers = (doc: LegalDocument, query: string, limit = 10): string[] => search(doc, query, limit).map((hit) => hit.number ?? hit.place.kind);

describe("ranking over the VAT title of the Codul fiscal", () => {
  const vat = vatTitle();

  it("puts art. 291 (Cotele) before art. 315^3, which holds TVA in its heading, for the standard rate", () => {
    const hits = search(vat, "cota standard TVA", 10);
    expect(hits.map((hit) => hit.number).slice(0, 2)).toEqual(["291", "315^3"]);
    expect(hits[0]).toMatchObject({ heading: "Cotele", path: ["Titlul VII", "Capitolul VIII"] });
    expect(fold(hits[0]?.excerpt ?? "")).toContain("cota standard");
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(searchDocument(vat, "cota standard TVA", 10).partial).toBe(false);
  });

  it("finds with an inflected word what the base form finds", () => {
    for (const query of ["cotele TVA", "cotei TVA", "cotelor TVA", "COTA tva"]) expect(numbers(vat, query)[0]).toBe("291");
    expect(numbers(vat, "cotele standard TVA")[0]).toBe("291");
  });

  it("finds the exemptions for exports under the article that is about them", () => {
    expect(numbers(vat, "scutiri de TVA pentru export")[0]).toBe("294");
  });

  it("does not let the long definitions article (art. 266) win by volume for a word it holds many times", () => {
    const hits = numbers(vat, "persoana impozabila", 3);
    expect(hits[0]).not.toBe("266");
  });

  it("finds dividend tax in its own articles of another title", () => {
    expect(numbers(vat, "impozit pe dividende")).toEqual(expect.arrayContaining(["43"]));
    expect(numbers(vat, "impozit pe dividende")[0]).toBe("43");
  });
});

describe("a stem and its endings", () => {
  it("strips the endings of Romanian nouns", () => {
    for (const form of ["cota", "cote", "cotei", "cotele", "cotelor"]) expect(stem(form)).toBe("cot");
    for (const form of ["impozit", "impozitul", "impozitului", "impozitele", "impozitelor"]) expect(stem(form)).toBe("impozit");
    for (const form of ["prescriptia", "prescriptiei", "prescriptiile", "prescriptiilor", "prescriptie"]) expect(stem(form)).toBe("prescript");
    for (const form of ["scutire", "scutirea", "scutiri", "scutirile", "scutirilor"]) expect(stem(form)).toBe("scutir");
  });

  it("leaves short words, numbers and words with no ending alone", () => {
    for (const word of ["tva", "art", "21", "6", "standard", "furt", "calificat"]) expect(stem(word)).toBe(word);
  });

  it("finds an inflected form either way round, and below the exact word", () => {
    const doc = documentOf([
      { number: "1", text: "Cotele se aplică conform legii." },
      { number: "2", text: "Cota se aplică conform legii." },
      { number: "3", text: "Altceva se aplică conform legii." },
    ]);
    for (const query of ["cota", "cotele", "cotei"]) expect(numbers(doc, query).sort()).toEqual(["1", "2"]);
    // The exact word stands above the stem match, the stem match above nothing.
    expect(numbers(doc, "cota")).toEqual(["2", "1"]);
    expect(numbers(doc, "cotele")).toEqual(["1", "2"]);
  });

  it("puts a stem match above a mere prefix match", () => {
    const doc = documentOf([
      { number: "1", text: "Impozitarea se aplică conform legii." },
      { number: "2", text: "Impozitele se aplică conform legii." },
    ]);
    expect(numbers(doc, "impozit")).toEqual(["2", "1"]);
  });

  it("forgives the cedilla and the comma forms in an inflected word", () => {
    const doc = documentOf([{ number: "1", text: "Ședințele consiliului se țin lunar." }]);
    for (const query of ["şedinţa", "sedinta", "ȘEDINȚELOR"]) expect(numbers(doc, query)).toEqual(["1"]);
  });

  it("puts the excerpt on the word the article holds, not on the one asked", () => {
    const filler = Array.from({ length: 60 }, () => "umplutură").join(" ");
    const doc = documentOf([{ number: "1", text: `${filler} Cotele aplicabile sunt următoarele. ${filler}` }]);
    expect(search(doc, "cota", 5)[0]?.excerpt).toContain("Cotele aplicabile");
  });
});

describe("weighing the words", () => {
  const filler = (count: number) => Array.from({ length: count }, (_, i) => `cuvânt${i}`).join(" ");

  it("lets a rare word outweigh a common one", () => {
    const common = Array.from({ length: 12 }, (_, i) => ({ number: `c${i}`, text: `TVA se plătește ${i}.` }));
    const doc = documentOf([
      ...common,
      // Four TVA and one standard, against one TVA and three standard.
      { number: "x", text: "TVA aici, TVA acolo, TVA peste tot, TVA și standard." },
      { number: "y", text: "TVA standard, standard și iar standard." },
    ]);
    expect(numbers(doc, "standard TVA")).toEqual(["y", "x"]);
  });

  it("prefers the words said together to the same words spread over a long article", () => {
    const doc = documentOf([
      { number: "1", text: `cota ${filler(80)} standard ${filler(80)} TVA` },
      { number: "2", text: `${filler(20)} cota standard de TVA ${filler(20)}` },
    ]);
    expect(numbers(doc, "cota standard TVA")).toEqual(["2", "1"]);
  });

  it("prefers words in one paragraph to the same words in different paragraphs", () => {
    const doc = documentOf([
      { number: "1", text: "cota standard\naltceva\nTVA se plătește" },
      { number: "2", text: "cota standard TVA se plătește\naltceva\naltceva" },
    ]);
    expect(numbers(doc, "cota standard TVA")).toEqual(["2", "1"]);
  });

  it("lets a heading lift an article, but not above a strong match in the text", () => {
    const strong = "Penalitatea de întârziere și majorarea se datorează. Penalitatea se calculează, iar majorarea de întârziere se adaugă; penalitatea și majorarea se plătesc.";
    const doc = documentOf([
      { number: "h", heading: "Penalitate majorare", text: "Dispoziție diversă fără alte cuvinte." },
      { number: "s", heading: "Calcul", text: strong },
      ...Array.from({ length: 10 }, (_, i) => ({ number: `f${i}`, text: `Alt articol numărul ${i}.` })),
    ]);
    const hits = search(doc, "penalitate majorare", 5);
    expect(hits.map((hit) => hit.number)).toEqual(["s", "h"]);
    // Equal text, the heading decides.
    const same = documentOf([
      { number: "a", heading: "Altceva", text: strong },
      { number: "b", heading: "Penalitate și majorare", text: strong },
    ]);
    expect(numbers(same, "penalitate majorare")).toEqual(["b", "a"]);
  });

  it("does not let a huge article win by volume", () => {
    const hugeText = `taxa de timbru. ${filler(1500)} taxa ${filler(1500)} de timbru, iar taxa și timbru ${filler(1500)}`;
    const doc = documentOf([
      { number: "huge", text: hugeText },
      { number: "small", text: "Taxa de timbru se plătește la depunere." },
      ...Array.from({ length: 20 }, (_, i) => ({ number: `f${i}`, text: `Alt articol numărul ${i}, scurt, fără cuvinte rare.` })),
    ]);
    expect(numbers(doc, "taxa timbru")).toEqual(["small", "huge"]);
  });

  it("scores the same on every call and for a second parse of the same words", () => {
    const articles = [{ number: "1", heading: "Taxa", text: "taxa de timbru și taxa locală" }, { number: "2", text: "taxa" }];
    expect(search(documentOf(articles), "taxa timbru", 5)).toEqual(search(documentOf(articles), "taxa timbru", 5));
  });
});

describe("the partial answer", () => {
  const doc = documentOf([
    { number: "1", text: "Taxa de timbru se plătește la depunere." },
    { number: "2", text: "Penalitatea se calculează pe zi." },
    { number: "3", text: "Taxa de timbru și penalitatea se plătesc împreună." },
    { number: "4", text: "Nimic din toate acestea." },
  ]);

  it("is not partial when an article holds every word", () => {
    expect(searchDocument(doc, "taxa penalitatea", 10)).toMatchObject({ partial: false });
    expect(numbers(doc, "taxa penalitatea")).toEqual(["3"]);
  });

  it("falls back to the articles that hold most words of a query of three or more, best first, and says so", () => {
    const result = searchDocument(doc, "taxa timbru zmeura", 10);
    expect(result.partial).toBe(true);
    expect(flat(result.hits).map((hit) => hit.number).sort()).toEqual(["1", "3"]);
    // Four words: an article must hold three of them.
    expect(searchDocument(doc, "taxa timbru penalitatea zmeura", 10)).toMatchObject({ partial: true, hits: [{ place: { number: "3" } }] });
  });

  it("finds an article that holds two of three words", () => {
    const result = searchDocument(doc, "penalitatea calculează zmeura", 10);
    expect(result.partial).toBe(true);
    expect(flat(result.hits).map((hit) => hit.number)).toEqual(["2"]);
  });

  it("answers nothing, not partial, when too few words are held", () => {
    expect(searchDocument(doc, "taxa zmeura mure afine", 10)).toEqual({ hits: [], partial: false });
    expect(searchDocument(doc, "taxa zmeura", 10)).toEqual({ hits: [], partial: false });
  });
});

describe("the words of a query", () => {
  it("leaves out words that mean nothing alone, unless nothing else is left", () => {
    const doc = documentOf([{ number: "1", text: "Impozit pe dividende." }, { number: "2", text: "Impozit pe profit." }]);
    expect(numbers(doc, "impozit pe dividende")).toEqual(["1"]);
    expect(numbers(doc, "de la")).toEqual([]);
    expect(numbers(documentOf([{ number: "1", text: "de la ei" }]), "de la")).toEqual(["1"]);
  });

  it("finds numbers and article references as they are", () => {
    const doc = documentOf([{ number: "1", text: "Cota este de 21%, conform art. 6^1 alin. (2)." }]);
    expect(numbers(doc, "21%")).toEqual(["1"]);
    expect(numbers(doc, "art. 6^1")).toEqual(["1"]);
  });
});

import { describe, expect, it } from "vitest";

import { parseDocument } from "../src/domain/page.js";
import { articleBlock, articleOf, failureOf, pageOf, parsedFixture } from "./support.js";

const fiscal = parsedFixture("cod-fiscal-315385", 315385);
const civil = parsedFixture("cod-civil-130143", 130143);
const penal = parsedFixture("cod-penal-109855", 109855);

describe("article labels and numbers", () => {
  it("reads every article of the page in document order, with its label as written", () => {
    expect(fiscal.articles.map((article) => article.label)).toEqual(["Articolul 1", "Articolul 2", "Articolul 3", "Articolul 4", "Articolul 8^1", "Articolul 18^2", "Articolul 27", "Articolul 138^1", "Articolul 148"]);
    expect(fiscal.articles.map((article) => article.number)).toEqual(["1", "2", "3", "4", "8^1", "18^2", "27", "138^1", "148"]);
    expect(fiscal.articles.map((article) => article.ordinal)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("writes an inserted article as digits, ^ and the index, as the portal does", () => {
    expect(articleOf(fiscal, "8^1").label).toBe("Articolul 8^1");
    expect(articleOf(civil, "2029^1").label).toBe("Articolul 2.029^1");
  });

  it("drops the dot that groups thousands, and a dot after the number", () => {
    expect(civil.articles.map((article) => article.number)).toEqual(["1", "2", "385", "386", "387", "388", "788", "1000", "1385", "2029^1"]);
    expect(articleOf(civil, "1000").label).toBe("Articolul 1.000");
    expect(articleOf(civil, "788").label).toBe("Articolul 788.");
  });

  it("reads the single article of a short act", () => {
    const decree = parsedFixture("decret-109879", 109879);
    expect(decree.articles.map((article) => article.number)).toEqual(["UNIC"]);
    expect(decree.articles[0]?.label).toBe("Articolul UNIC");
  });

  it("reads the roman numerals amending acts number their articles with", () => {
    const doc = parseDocument(pageOf(articleBlock("Articolul I", "<span class=\"S_PAR\">x</span>") + articleBlock("Articolul II^1", "<span class=\"S_PAR\">y</span>")), 1);
    expect(doc.articles.map((article) => article.number)).toEqual(["I", "II^1"]);
  });
});

describe("headings", () => {
  it("takes the marginal heading from the first paragraph, which the portal writes there", () => {
    expect(articleOf(fiscal, "1").heading).toBe("Scopul și sfera de cuprindere a Codului fiscal");
    expect(articleOf(civil, "1385").heading).toBe("Întinderea reparației");
    expect(articleOf(penal, "112^1").heading).toBe("Confiscarea extinsă");
  });

  it("leaves the heading empty when the article's only paragraph is its text (an abrogated one)", () => {
    const abrogated = articleOf(fiscal, "138^1");
    expect(abrogated.heading).toBe("");
    expect(abrogated.text).toBe("Abrogat.");
  });

  it("leaves the heading empty when the article starts with its first alineat", () => {
    const labour = parsedFixture("cod-muncii-128647", 128647);
    expect(labour.articles.map((article) => article.heading)).toEqual(["", "", ""]);
    expect(articleOf(labour, "1").text.startsWith("(1) Prezentul cod reglementează")).toBe(true);
  });

  it("uses the S_ART_DEN when the portal fills it", () => {
    const doc = parseDocument(pageOf(articleBlock("Articolul 5", "<span class=\"S_PAR\">Text.</span><span class=\"S_PAR\">Mai mult.</span>", "Denumire")), 1);
    expect(doc.articles[0]).toMatchObject({ heading: "Denumire", text: "Text.\nMai mult." });
  });

  it("does not take a first paragraph that is itself made of items for a heading", () => {
    const body = "<span class=\"S_PAR\">Introducere:<span class=\"S_LIT\"><span class=\"S_LIT_TTL\">a)</span><span class=\"S_LIT_BDY\">una</span></span></span><span class=\"S_PAR\">Final.</span>";
    const doc = parseDocument(pageOf(articleBlock("Articolul 5", body)), 1);
    expect(doc.articles[0]).toMatchObject({ heading: "", text: "Introducere:\n  a) una\nFinal." });
  });
});

describe("text", () => {
  it("writes one line per alineat with its marker kept", () => {
    const lines = articleOf(fiscal, "1").text.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines.map((line) => line.slice(0, 3))).toEqual(["(1)", "(2)", "(3)", "(4)"]);
    expect(lines[2]).toBe("(3) Dacă orice prevedere a prezentului cod contravine unei prevederi a unui tratat la care România este parte, se aplică prevederea acelui tratat.");
  });

  it("indents the letters under an alineat and the items under a paragraph by two spaces", () => {
    const inserted = articleOf(fiscal, "8^1").text.split("\n");
    expect(inserted[1]).toMatch(/^\(2\) Rezidența în România/);
    expect(inserted[2]).toMatch(/^ {2}a\) copia legalizată/);
    expect(inserted[3]).toMatch(/^ {2}b\) copia legalizată/);
    expect(inserted.filter((line) => /^\(\d\)/.test(line))).toHaveLength(7);
    const principles = articleOf(fiscal, "3").text.split("\n");
    expect(principles[0]).toBe("Impozitele și taxele reglementate de prezentul cod se bazează pe următoarele principii:");
    expect(principles.slice(1).map((line) => line.slice(0, 5))).toEqual(["  a) ", "  b) ", "  c) ", "  d) ", "  e) "]);
  });

  it("decodes entities, collapses whitespace and leaves no placeholder of the portal's page behind", () => {
    for (const article of [...fiscal.articles, ...civil.articles, ...penal.articles]) {
      expect(article.text).not.toMatch(/&(?:\w+|#\d+);|\u00a0|\r/);
      expect(article.text).not.toMatch(/(^|\n) *\.\.\. *(\n|$)/);
      expect(article.text).not.toMatch(/(^|\n) *\+ /);
      expect(article.text).toBe(article.text.trim());
      expect(article.text).not.toMatch(/\S {2,}\S|\n\n/);
    }
    const doc = parseDocument(pageOf(articleBlock("Articolul 1", "<span class=\"S_PAR\">  Un&nbsp;text   cu &amp; entit&#259;&#539;i,\n pe   dou&#259; r&acirc;nduri. <!----></span>")), 1);
    expect(doc.articles[0]?.text).toBe("Un text cu & entități, pe două rânduri.");
  });

  it("keeps a reference's words in the text of its paragraph", () => {
    expect(articleOf(fiscal, "1").text).toContain("prevăzute la art. 2 alin. (2), care sunt venituri");
  });

  it("writes a table as a Markdown table, one line per row", () => {
    const table = "<span class=\"S_BLC\"><span class=\"S_BLC_TTL\"></span><span class=\"S_BLC_BDY\"><table><tr><td><span class=\"S_PAR\">Nr.</span></td><td><span class=\"S_PAR\">Suma</span></td></tr><tr><td>1</td><td>20,00%</td></tr></table></span></span>";
    const doc = parseDocument(pageOf(articleBlock("Articolul 1", `<span class="S_PAR">Cote</span><span class="S_PAR">Cotele sunt:</span>${table}`)), 1);
    expect(doc.articles[0]?.text).toBe("Cotele sunt:\n| Nr. | Suma |\n| --- | --- |\n| 1 | 20,00% |");
  });

  it("does not let a self-closing span swallow the next article", () => {
    const html = pageOf(`${articleBlock("Articolul 1", "<span class=\"S_BLC_BDY\" id=\"a\"/><span class=\"S_PAR\">Unu.</span>")}${articleBlock("Articolul 2", "<span class=\"S_PAR\">Doi.</span>")}`);
    expect(parseDocument(html, 1).articles.map((article) => article.number)).toEqual(["1", "2"]);
  });
});

describe("notes", () => {
  it("keeps a Notă block out of the text and in the notes, in document order", () => {
    const labour = parsedFixture("cod-muncii-128647", 128647);
    const note = "<span class=\"S_NTA\"><span class=\"S_NTA_TTL\"> Notă </span><span class=\"S_NTA_SHORT\">...</span><span><br /><span class=\"S_NTA_PAR\">Prima notă.</span><br /><span class=\"S_NTA_PAR\">A doua linie.</span></span></span>";
    const doc = parseDocument(pageOf(articleBlock("Articolul 1", `<span class="S_PAR">Titlu</span><span class="S_ALN"><span class="S_ALN_TTL">(1)</span> <span class="S_ALN_BDY">Text.</span></span>${note}<span class="S_ALN"><span class="S_ALN_TTL">(2)</span> <span class="S_ALN_BDY">Alt text.</span></span>`)), 1);
    expect(doc.articles[0]).toMatchObject({ heading: "Titlu", text: "(1) Text.\n(2) Alt text.", notes: ["Prima notă.\nA doua linie."] });
    expect(labour.articles.every((article) => !article.text.includes("Notă"))).toBe(true);
  });

  it("takes the portal's own amendment annotations out of the text and into the notes", () => {
    const inserted = articleOf(fiscal, "8^1");
    expect(inserted.text).not.toContain("(la ");
    expect(inserted.notes).toHaveLength(1);
    expect(inserted.notes[0]).toMatch(/^\(la 01-01-2021, Capitolul III din Titlul I a fost completat de Punctul 2, Articolul I din LEGEA nr\. 296/);
  });

  it("keeps the annotation of an abrogated article apart from its text, then the note that follows it", () => {
    const abrogated = articleOf(fiscal, "138^1");
    expect(abrogated.text).toBe("Abrogat.");
    expect(abrogated.notes).toHaveLength(2);
    expect(abrogated.notes[0]).toMatch(/^\(la 01-01-2025, Articolul 138\^1/);
    expect(abrogated.notes[1]).toMatch(/^Potrivit alin\. \(3\) al art\. LXV/);
  });

  it("collects the notes of every part of an article, whatever the depth, and none that is not there", () => {
    expect(articleOf(civil, "1385").notes).toHaveLength(2);
    expect(articleOf(fiscal, "3").notes).toEqual([]);
    expect(articleOf(penal, "5").notes[0]).toMatch(/^Decizie de admitere: HP nr\. 21\/2014/);
    expect(articleOf(penal, "5").notes[0]).toContain("\n");
  });
});

describe("the outline", () => {
  const outline = (doc: typeof fiscal) => doc.outline.map((division) => `${"  ".repeat(division.depth)}${division.label}|${division.name}|${division.firstArticle}-${division.lastArticle}`);

  it("nests titles, chapters and sections with the first and last article each holds", () => {
    expect(outline(fiscal)).toEqual([
      "Titlul I|Dispoziții generale|1-8^1",
      "  Capitolul I|Scopul și sfera de cuprindere a Codului fiscal|1-2",
      "  Capitolul II|Aplicarea și modificarea Codului fiscal|3-4",
      "  Capitolul III|Definiții|8^1-8^1",
      "Titlul II|Impozitul pe profit|18^2-27",
      "  Capitolul I|Dispoziții generale|18^2-18^2",
      "  Capitolul II|Calculul rezultatului fiscal|27-27",
      "  Anexa nr. 1|LISTA SOCIETĂȚILOR|undefined-undefined",
      "  Anexa nr. 2|LISTA IMPOZITELOR|undefined-undefined",
      "Titlul V|Contribuții sociale obligatorii|138^1-148",
      "  Capitolul II|Contribuțiile de asigurări sociale datorate bugetului asigurărilor sociale de stat|138^1-148",
      "    Secţiunea a 2-a|Veniturile pentru care se datorează contribuția și cotele de contribuții|138^1-138^1",
      "    Secţiunea a 5-a|Contribuția de asigurări sociale datorată de persoanele fizice care realizează venituri din activități independente și din drepturi de proprietate intelectuală|148-148",
      "Titlul VII|Taxa pe valoarea adăugată|undefined-undefined",
      "  Capitolul XV|Dispoziții tranzitorii|undefined-undefined",
      "    Anexa||undefined-undefined",
      "  Anexa nr. 1||undefined-undefined",
      "Titlul VIII|Accize și alte taxe speciale|undefined-undefined",
      "  Anexa nr. 1||undefined-undefined",
      "  Anexa nr. 2||undefined-undefined",
    ]);
    expect(fiscal.outline.slice(0, 4).map((division) => division.kind)).toEqual(["title", "chapter", "chapter", "chapter"]);
    expect(fiscal.outline.filter((division) => division.kind === "annex")).toHaveLength(6);
  });

  it("lists a division that holds no article, with no first and last", () => {
    const titleVii = fiscal.outline.find((division) => division.label === "Titlul VII");
    expect(titleVii).toMatchObject({ kind: "title", name: "Taxa pe valoarea adăugată", depth: 0, firstArticle: undefined, lastArticle: undefined });
  });

  it("takes a division's name from its first paragraph when the portal leaves the name empty", () => {
    const section = fiscal.outline.find((division) => division.label === "Secţiunea a 5-a");
    expect(section?.name).toBe("Contribuția de asigurări sociale datorată de persoanele fizice care realizează venituri din activități independente și din drepturi de proprietate intelectuală");
    expect(section).toMatchObject({ depth: 2, firstArticle: "148", lastArticle: "148" });
  });

  it("gives every article the labels of the divisions that hold it, outermost first", () => {
    expect(articleOf(fiscal, "138^1").path).toEqual(["Titlul V", "Capitolul II", "Secţiunea a 2-a"]);
    expect(articleOf(fiscal, "1").path).toEqual(["Titlul I", "Capitolul I"]);
    expect(articleOf(penal, "5").path).toEqual(["Partea GENERALĂ", "Titlul I", "Capitolul II", "Secţiunea 1"]);
  });

  it("covers books and the numbered points the Civil Code groups articles under", () => {
    expect(outline(civil)).toEqual([
      "Titlul PRELIMINAR|Despre legea civilă**)|1-2",
      "  Capitolul I|Dispoziții generale|1-2",
      "Cartea a II-a|Despre familie*)|385-388",
      "  Titlul II|Căsătoria|385-388",
      "    Capitolul VII|Desfacerea căsătoriei|385-388",
      "      Secţiunea a 2-a|Efectele divorțului|385-388",
      "        I.|Efecte cu privire la regimul matrimonial|385-387",
      "        II.|Dreptul la despăgubiri|388-388",
      "Cartea a III-a|Despre bunuri*)|788-788",
      "  Titlul IV|Fiducia|788-788",
      "Cartea a IV-a|Despre moștenire și liberalități*)|1000-1000",
      "  Titlul III|Liberalitățile|1000-1000",
      "    Capitolul I|Dispoziții comune|1000-1000",
      "      Secţiunea a 3-a|Substituțiile fideicomisare|1000-1000",
      "Cartea a V-a|Despre obligații*)|1385-2029^1",
      "  Titlul II|Izvoarele obligațiilor|1385-1385",
      "    Capitolul IV|Răspunderea civilă|1385-1385",
      "      Secţiunea a 6-a|Repararea prejudiciului în cazul răspunderii delictuale|1385-1385",
      "  Titlul IX|Diferite contracte speciale|2029^1-2029^1",
      "    Capitolul IX|Contractul de mandat|2029^1-2029^1",
      "      Secţiunea a 2-a|Mandatul cu reprezentare|2029^1-2029^1",
    ]);
    expect(civil.outline.filter((division) => division.kind === "book")).toHaveLength(4);
    expect(civil.outline.filter((division) => division.kind === "subsection").map((division) => division.label)).toEqual(["I.", "II."]);
    expect(articleOf(civil, "386").path).toEqual(["Cartea a II-a", "Titlul II", "Capitolul VII", "Secţiunea a 2-a", "I."]);
  });

  it("covers parts, and leaves out the part that only holds a table of contents", () => {
    expect(penal.outline.filter((division) => division.kind === "part").map((division) => `${division.label}|${division.firstArticle}-${division.lastArticle}`)).toEqual(["Partea GENERALĂ|1-112^1", "Partea SPECIALĂ|218^1-219^2"]);
  });

  it("covers the paragraphs (§) of a section", () => {
    const procedure = parsedFixture("cod-procedura-penala-120611", 120611);
    const paragraphs = procedure.outline.filter((division) => division.label.startsWith("§"));
    expect(paragraphs.map((division) => `${division.kind}|${division.label}|${division.name}|${division.depth}|${division.firstArticle}`)).toEqual(["subsection|§ 1.|Protecția martorilor amenințați|4|125", "subsection|§ 2.|Protecția martorilor vulnerabili|4|130"]);
    expect(articleOf(procedure, "130").path).toEqual(["Partea GENERALĂ", "Titlul IV", "Capitolul II", "Secţiunea a 5-a", "§ 2."]);
  });

  it("keeps an article's number inside its division's range for every division of every fixture", () => {
    for (const doc of [fiscal, civil, penal]) {
      for (const division of doc.outline) {
        if (division.firstArticle === undefined) continue;
        const first = doc.articles.findIndex((article) => article.number === division.firstArticle);
        const last = doc.articles.findIndex((article) => article.number === division.lastArticle);
        expect(first).toBeGreaterThanOrEqual(0);
        expect(last).toBeGreaterThanOrEqual(first);
      }
    }
  });
});

describe("versions and form", () => {
  it("is consolidated on the date of the version the page shows, which is the page's own document", () => {
    expect(fiscal.form).toEqual({ kind: "consolidated", consolidatedOn: "2026-10-25" });
    expect(fiscal.versions[0]).toEqual({ docId: 315385, consolidatedOn: "2026-10-25" });
  });

  it("lists every consolidation, newest first, each with its document", () => {
    expect(fiscal.versions).toHaveLength(93);
    expect(fiscal.versions.slice(0, 3)).toEqual([
      { docId: 315385, consolidatedOn: "2026-10-25" },
      { docId: 314311, consolidatedOn: "2026-10-18" },
      { docId: 312601, consolidatedOn: "2026-08-08" },
    ]);
    const dates = fiscal.versions.map((version) => version.consolidatedOn);
    expect([...dates].sort().reverse()).toEqual(dates);
    expect(fiscal.versions.at(-1)).toEqual({ docId: 171769, consolidatedOn: "2016-01-01" });
  });

  it("reads an older consolidation as the one the page shows, with the same list", () => {
    const older = parsedFixture("cod-fiscal-314311", 314311);
    expect(older.form).toEqual({ kind: "consolidated", consolidatedOn: "2026-10-18" });
    expect(older.versions).toHaveLength(93);
    expect(older.versions[0]).toEqual({ docId: 315385, consolidatedOn: "2026-10-25" });
    expect(older.versions[1]).toEqual({ docId: 314311, consolidatedOn: "2026-10-18" });
    expect(older.docId).toBe(314311);
  });

  it("is consolidated on the shown date even when the link carries no id of its own", () => {
    expect(civil.form).toEqual({ kind: "consolidated", consolidatedOn: "2026-05-03" });
    expect(civil.versions[0]).toEqual({ docId: 130143, consolidatedOn: "2026-05-03" });
  });

  it("is the basic form, with no versions, when the page lists no consolidation", () => {
    const decree = parsedFixture("decret-109879", 109879);
    expect(decree.form).toEqual({ kind: "basic" });
    expect(decree.versions).toEqual([]);
  });

  it("is the basic form when the list holds no selected consolidation", () => {
    const link = "<a title=\"Consolidarea din 01.02.2020\" href=\"~/../../../Public/DetaliiDocument/55\">01.02.2020</a>";
    const doc = parseDocument(`<div>${link}</div>${pageOf(articleBlock("Articolul 1", "<span class=\"S_PAR\">x</span>"))}`, 7);
    expect(doc.form).toEqual({ kind: "basic" });
    expect(doc.versions).toEqual([{ docId: 55, consolidatedOn: "2020-02-01" }]);
  });
});

describe("annexes", () => {
  it("reads an annex's label, its name and its body as text", () => {
    expect(fiscal.annexes).toHaveLength(6);
    const first = fiscal.annexes[0];
    expect(first).toMatchObject({ label: "Anexa nr. 1", name: "LISTA SOCIETĂȚILOR" });
    expect(first?.text.split("\n")[0]).toBe("la care se face referire la art. 24 alin. (1) lit. b)");
    expect(first?.text).toContain("\n  a) societăți constituite în temeiul Regulamentului");
  });

  it("reads a table of an annex as a Markdown table", () => {
    const table = fiscal.annexes.find((annex) => annex.text.includes("Denumirea produsului sau a grupei de produse"));
    expect(table?.text.split("\n").slice(0, 2)).toEqual([expect.stringMatching(/^\| Nr\. crt\. \| Denumirea produsului sau a grupei de produse \| U\.M\. \| Acciza \(lei\/U\.M\.\)/), expect.stringMatching(/^\| --- \|/)]);
  });

  it("reads an abrogated annex and one that has no number", () => {
    expect(fiscal.annexes.map((annex) => annex.label)).toEqual(["Anexa nr. 1", "Anexa nr. 2", "Anexa", "Anexa nr. 1", "Anexa nr. 1", "Anexa nr. 2"]);
    expect(fiscal.annexes[3]).toMatchObject({ label: "Anexa nr. 1", name: "", text: "Abrogată", path: ["Titlul VII"] });
    expect(fiscal.annexes[3]?.notes[0]).toMatch(/^\(la 01-01-2024, Anexa nr\. 1, Titlul VII a fost abrogată/);
    expect(fiscal.annexes[2]?.text.split("\n")[0]).toBe("Declarație pe propria răspundere");
  });

  it("keeps the divisions inside an annex as lines of its text, out of the outline and the articles", () => {
    const procedure = parsedFixture("cod-procedura-fiscala-170007", 170007);
    expect(procedure.articles.map((article) => article.number)).toEqual(["1", "2"]);
    expect(procedure.annexes.map((annex) => annex.label)).toEqual(["Anexa nr. 2", "Anexa nr. 4"]);
    const lines = procedure.annexes[1]?.text.split("\n") ?? [];
    expect(lines).toContain("Partea I");
    expect(lines[lines.indexOf("Partea I") + 1]).toBe("  Testul beneficiului principal");
    expect(procedure.outline.filter((division) => division.kind === "annex")).toHaveLength(2);
    expect(procedure.outline.some((division) => division.label === "Partea I")).toBe(false);
  });
});

describe("the act's heading and enacting formula", () => {
  it("heads the act with its title and what S_HDR adds", () => {
    expect(fiscal.title).toBe("CODUL FISCAL din 8 septembrie 2015 (Legea nr. 227/2015)");
    expect(penal.title).toBe("CODUL PENAL din 17 iulie 2009 (LEGEA nr. 286/2009)");
  });

  it("heads an act whose subject is a plain paragraph before the issuer table", () => {
    const decree = parsedFixture("decret-109879", 109879);
    expect(decree.title.startsWith("DECRET nr. 1.212 din 17 iulie 2009")).toBe(true);
    expect(decree.title).toContain("pentru promulgarea Legii privind Codul civil");
  });

  it("keeps the text before the first article, without the notes that stand there", () => {
    expect(fiscal.preamble).toBe("Parlamentul României adoptă prezenta lege.");
    const note = "<span class=\"S_NTA\"><span class=\"S_NTA_TTL\"> Notă </span><span><br /><span class=\"S_NTA_PAR\">Reproducem prevederile unei ordonanțe.</span></span></span>";
    const noted = parseDocument(pageOf(`${note}<span class="S_PAR">Parlamentul adoptă prezenta lege.</span>${articleBlock("Articolul 1", "<span class=\"S_PAR\">x</span>")}<span class="S_PAR">București, 8 septembrie 2015.</span>`), 1);
    expect(noted.preamble).toBe("Parlamentul adoptă prezenta lege.");
    const decree = parsedFixture("decret-109879", 109879);
    expect(decree.preamble.split("\n").at(-1)).toMatch(/decretează:$/);
    expect(penal.preamble).toBe("");
  });
});

describe("an unreadable page", () => {
  it("fails with drift when the page holds no act", () => {
    expect(failureOf(() => parseDocument("<html><body><h1>Pagina nu a fost gasita</h1></body></html>", 1))).toMatchObject({ kind: "drift" });
    expect(failureOf(() => parseDocument("", 1))).toMatchObject({ kind: "drift" });
  });

  it("fails with drift when the act's heading is empty", () => {
    expect(failureOf(() => parseDocument(pageOf("", ""), 1))).toMatchObject({ kind: "drift" });
  });

  it("fails with drift, naming the label, when an article's number cannot be read", () => {
    const error = failureOf(() => parseDocument(pageOf(articleBlock("Articolul bis", "<span class=\"S_PAR\">x</span>")), 1));
    expect(error).toMatchObject({ kind: "drift" });
    expect(error.message).toContain("Articolul bis");
  });

  const block = (label: string, text: string): string => articleBlock(label, `<span class="S_PAR">${text}</span>`);

  it("reads the lettered articles inserted after an inserted one, as Legea 31/1990 has them", () => {
    const doc = parseDocument(pageOf(block("Articolul 270^2", "unu") + block("Articolul 270^2 a)", "doi") + block("Articolul 270^2 b)", "trei") + block("Articolul 270^3", "patru")), 798);
    expect(doc.articles.map((article) => article.number)).toEqual(["270^2", "270^2a", "270^2b", "270^3"]);
    expect(articleOf(doc, "270^2a")).toMatchObject({ label: "Articolul 270^2 a)", text: "doi" });
  });

  it("keeps the text of an article whose number cannot be read with the article before it", () => {
    const note = '<span class="S_PAR">(la 01-01-2020, Articolul bis a fost introdus de LEGEA nr. 1)</span>';
    const doc = parseDocument(pageOf(block("Articolul 1", "unu") + articleBlock("Articolul bis", `<span class="S_PAR">doi</span>${note}`) + block("Articolul 2", "trei")), 1);
    expect(doc.articles.map((article) => [article.number, article.text, article.ordinal])).toEqual([["1", "unu\nArticolul bis\ndoi", 0], ["2", "trei", 1]]);
    expect(articleOf(doc, "1").notes).toEqual(["(la 01-01-2020, Articolul bis a fost introdus de LEGEA nr. 1)"]);
  });

  it("gives an unreadable first article's text to the one after it", () => {
    const doc = parseDocument(pageOf(block("Articolul bis", "unu") + block("Articolul 2", "doi")), 1);
    expect(doc.articles.map((article) => [article.number, article.text])).toEqual([["2", "Articolul bis\nunu\ndoi"]]);
  });

  it("fails with drift when a consolidation link names no document", () => {
    const link = "<a title=\"Consolidarea din 01.02.2020\" href=\"~/../../../Public/Altceva\">01.02.2020</a>";
    expect(failureOf(() => parseDocument(`${link}${pageOf("")}`, 1))).toMatchObject({ kind: "drift" });
  });

  it("reads an act with no article at all (an annex only, say) rather than failing", () => {
    const doc = parseDocument(pageOf("<span class=\"S_ANX\"><span class=\"S_ANX_TTL\">Anexa nr. 1</span><span class=\"S_ANX_DEN\">Lista</span><span class=\"S_ANX_BDY\"><span class=\"S_PAR\">Unu</span></span></span>"), 1);
    expect(doc.articles).toEqual([]);
    expect(doc.annexes).toEqual([{ label: "Anexa nr. 1", name: "Lista", text: "Unu", notes: [], path: [] }]);
    expect(doc.points).toEqual([]);
  });
});

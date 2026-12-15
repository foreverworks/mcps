import { describe, expect, it } from "vitest";

import { parseDocument } from "../src/domain/page.js";
import { articleBlock, articleOf, pageOf, parsedFixture } from "./support.js";

const fiscal = parsedFixture("cod-fiscal-171282", 171282);
const insolvency = parsedFixture("cod-insolventei-159286", 159286);

/** The text of an article of a made-up page. */
const textOfBody = (body: string): string => parseDocument(pageOf(articleBlock("Articolul 1", body)), 1).articles[0]?.text ?? "";

const par = (text: string): string => `<span class="S_PAR">${text}</span>`;
const cell = (text: string, attributes = ""): string => `<td ${attributes}>${par(text)}</td>`;
const table = (...rows: string[]): string => `<table>${rows.map((row) => `<tr>${row}</tr>`).join("")}</table>`;

/** The cells of a Markdown row: split on the pipes that are not escaped. */
const cellsOf = (line: string): string[] =>
  line
    .trim()
    .slice(1, -1)
    .split(/(?<!\\)\|/)
    .map((part) => part.trim());

/** The Markdown tables of a text, each as its rows. */
const tablesIn = (text: string): string[][] => {
  const found: string[][] = [];
  let current: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().startsWith("|")) current.push(line.trim());
    else if (current.length > 0) {
      found.push(current);
      current = [];
    }
  }
  if (current.length > 0) found.push(current);
  return found;
};

describe("a table with merged cells", () => {
  const deduction = tablesIn(articleOf(fiscal, "77").text)[0] ?? [];

  it("gives every row of art. 77's deduction table as many cells as the header has", () => {
    expect(deduction.length).toBeGreaterThan(40);
    const widths = new Set(deduction.map((row) => cellsOf(row).length));
    expect([...widths]).toEqual([7]);
  });

  it("names the columns under a header that spans several, over two or three rows", () => {
    const header = cellsOf(deduction[0] ?? "");
    expect(header.slice(2)).toEqual([
      "Persoane aflate în întreținere / fără / Procent din salariul minim",
      "Persoane aflate în întreținere / 1 pers. / Procent din salariul minim",
      "Persoane aflate în întreținere / 2 pers. / Procent din salariul minim",
      "Persoane aflate în întreținere / 3 pers. / Procent din salariul minim",
      "Persoane aflate în întreținere / 4 și peste / Procent din salariul minim",
    ]);
    // "Venit brut lunar" is one cell over two columns: it heads both.
    expect(header.slice(0, 2)).toEqual(["Venit brut lunar", "Venit brut lunar"]);
    expect(deduction[1]).toBe("| --- | --- | --- | --- | --- | --- | --- |");
  });

  it("reads each value with its own row", () => {
    expect(deduction).toContain("| 1 | salariul minim | 20,00% | 25,00% | 30,00% | 35,00% | 45,00% |");
    expect(deduction).toContain("| salariul minim + 1 leu | salariul minim + 50 lei | 19,50% | 24,50% | 29,50% | 34,50% | 44,50% |");
  });

  it("carries a cell that spans rows down into each of them (the excise annex's number and unit)", () => {
    const annex = fiscal.annexes[0];
    expect(annex?.label).toBe("Anexa nr. 1");
    const rows = tablesIn(annex?.text ?? "")[0] ?? [];
    expect(cellsOf(rows[0] ?? "")).toEqual(["Nr. crt.", "Denumirea produsului sau a grupei de produse", "U.M.", "Acciza (lei/U.M.) / 2024", "Acciza (lei/U.M.) / 2025", "Acciza (lei/U.M.) / 2026"]);
    // "2." and "hl de produs" are written once, on the row of "Vinuri", for three rows.
    expect(rows).toContain("| 2. | 2.1. vinuri liniștite | hl de produs | 0,00 | 10 | 11 |");
    expect(rows.map((row) => cellsOf(row).length)).toEqual(rows.map(() => 6));
  });

  it("keeps a title written across the whole table apart from its columns", () => {
    const rows = tablesIn(fiscal.annexes[0]?.text ?? "")[0] ?? [];
    expect(rows).toContain("| Alcool și băuturi alcoolice |  |  |  |  |  |");
  });

  it("keeps every table of the fixtures rectangular", () => {
    for (const article of [...fiscal.articles, ...insolvency.articles]) for (const rows of tablesIn(article.text)) expect(new Set(rows.map((row) => cellsOf(row).length)).size).toBe(1);
  });
});

describe("tables as Markdown", () => {
  it("writes the first row as the header when nothing in the table says more", () => {
    const text = textOfBody(table(cell("Rang") + cell("Coeficient"), cell("0") + cell("8,00"), cell("I") + cell("5,00")));
    expect(text).toBe("| Rang | Coeficient |\n| --- | --- |\n| 0 | 8,00 |\n| I | 5,00 |");
  });

  it("escapes a pipe in a cell so it stays one cell", () => {
    const text = textOfBody(table(cell("Formula") + cell("Sens"), cell("a | b") + cell("sau")));
    expect(text).toBe("| Formula | Sens |\n| --- | --- |\n| a \\| b | sau |");
    expect(cellsOf(text.split("\n")[2] ?? "")).toEqual(["a \\| b", "sau"]);
    // A backslash before the pipe is escaped too, or it would undo the pipe's escape.
    expect(textOfBody(table(cell("Formula"), cell("a\\| b")))).toContain("| a\\\\\\| b |");
  });

  it("repeats a cell that spans columns in each, and carries one that spans rows down", () => {
    const text = textOfBody(table(cell("A", 'rowspan="2"') + cell("B", 'colspan="2"'), cell("b1") + cell("b2"), cell("x") + cell("1") + cell("2")));
    expect(text).toBe("| A | B / b1 | B / b2 |\n| --- | --- | --- |\n| x | 1 | 2 |");
  });

  it("does not read an empty or invalid span as a span, and clamps one that runs past the table", () => {
    const text = textOfBody(table(cell("A", 'colspan="" rowspan=""') + cell("B", 'colspan="0" rowspan="abc"'), cell("1", 'rowspan="9"') + cell("2")));
    expect(text).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |");
  });

  it("writes a cell with several paragraphs on one line", () => {
    const text = textOfBody(table(cell("Rang") + cell("Note"), `<td>${par("unu")}${par("doi")}</td>` + cell("x")));
    expect(text).toBe("| Rang | Note |\n| --- | --- |\n| unu doi | x |");
  });

  it("leaves rows with no text out and pads a short row", () => {
    const text = textOfBody(table(cell("A") + cell("B"), "<td></td><td></td>", cell("1")));
    expect(text).toBe("| A | B |\n| --- | --- |\n| 1 |  |");
  });

  it("puts a title written across the whole table on a line before it, and a banner row in the middle in its first column", () => {
    const wide = (text: string): string => cell(text, 'colspan="2"');
    const text = textOfBody(table(wide("LISTA"), cell("Rang") + cell("Valoare"), wide("Zona A"), cell("I") + cell("5")));
    expect(text).toBe("LISTA\n| Rang | Valoare |\n| --- | --- |\n| Zona A |  |\n| I | 5 |");
  });

  it("keeps two tables one after the other as two", () => {
    const text = textOfBody(table(cell("A") + cell("B"), cell("1") + cell("2")) + table(cell("C") + cell("D"), cell("3") + cell("4")));
    expect(tablesIn(text)).toHaveLength(2);
  });

  it("keeps the notes of a table's cells in the article's notes", () => {
    const note = '<span class="S_NTA"><span class="S_NTA_TTL">Notă</span><span class="S_NTA_PAR">Vezi anexa.</span></span>';
    const doc = parseDocument(pageOf(articleBlock("Articolul 1", table(cell("A") + `<td>${par("b")}${note}</td>`, cell("1") + cell("2")))), 1);
    expect(doc.articles[0]?.notes).toEqual(["Vezi anexa."]);
    expect(doc.articles[0]?.text).toBe("| A | b |\n| --- | --- |\n| 1 | 2 |");
  });
});

describe("a lead-in is not a heading", () => {
  const item = (marker: string, text: string): string => `<span class="S_PCT"><span class="S_PCT_TTL">${marker}</span><span class="S_PCT_BDY">${text}</span></span>`;
  const alineat = (marker: string, text: string): string => `<span class="S_ALN"><span class="S_ALN_TTL">${marker}</span><span class="S_ALN_BDY">${text}</span></span>`;
  const heading = (body: string): string => parseDocument(pageOf(articleBlock("Articolul 1", body)), 1).articles[0]?.heading ?? "?";

  it("keeps the Insolvency Law's lead-ins in the text of their articles", () => {
    for (const number of ["4", "161", "311^1"]) {
      const article = articleOf(insolvency, number);
      expect(article.heading).toBe("");
      expect(article.text.split("\n")[0]).toMatch(/:$/);
      expect(article.text.split("\n")[1]).toMatch(/^1\. /);
    }
    expect(articleOf(insolvency, "4").text.split("\n")[0]).toBe("Prevederile prezentei legi se bazează pe următoarele principii:");
  });

  it("still takes a heading that ends with a colon when the first alineat follows (the Fiscal Code's art. 157)", () => {
    const article = articleOf(fiscal, "157");
    expect(article.heading).toBe("Baza de calcul al contribuției de asigurări sociale de sănătate în cazul persoanelor fizice care realizează venituri din salarii sau asimilate salariilor:");
    expect(article.text.startsWith("(1) Baza lunară de calcul")).toBe(true);
  });

  it("takes the paragraph before a list of items for a heading unless it ends with a colon", () => {
    expect(heading(par("Principii") + item("1.", "unu") + item("2.", "doi"))).toBe("Principii");
    expect(heading(par("Principii:") + item("1.", "unu") + item("2.", "doi"))).toBe("");
  });

  it("takes a heading that ends with a colon when an alineat or a paragraph follows", () => {
    expect(heading(par("Definiții:") + alineat("(1)", "text"))).toBe("Definiții:");
    expect(heading(par("Definiții:") + par("text"))).toBe("Definiții:");
  });

  it("takes a paragraph the portal annotated as an amended marginal heading for one, whatever follows", () => {
    const annotation = '<span class="S_PAR">(la 01-01-2018, Denumirea marginală a articolului 1 a fost modificată de Punctul 70, Articolul I din OUG nr. 79/2017)</span>';
    expect(heading(`<span class="S_PAR">Principii:${annotation}</span>` + item("1.", "unu") + item("2.", "doi"))).toBe("Principii:");
    const other = '<span class="S_PAR">(la 01-01-2018, Alineatul (1) a fost modificat de Punctul 70, Articolul I din OUG nr. 79/2017)</span>';
    expect(heading(`<span class="S_PAR">Principii:${other}</span>` + item("1.", "unu"))).toBe("");
  });
});

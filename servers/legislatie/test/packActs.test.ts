/** What stops a build of the copy: every fault that would make an answer wrong or leave something out of it. */
import { createHash } from "node:crypto";

import type { SchemaElement } from "hyparquet";
import { ByteWriter, parquetWrite } from "hyparquet-writer";
import { describe, expect, it } from "vitest";

import { type ArticleRow, type DatasetFile, readRows, type Rows } from "../scripts/dataset.js";
import { fewerThan, packActs, unitOf } from "../scripts/packActs.js";
import { readBack } from "../scripts/readBack.js";
import { ACTS, packed, rowsOf } from "./heldFixture.js";

const rows = rowsOf(ACTS);
const articles = (change: (row: ArticleRow, index: number) => readonly ArticleRow[]): Rows => ({ ...rows, articles: rows.articles.flatMap(change) });
const isSecond = (row: ArticleRow): boolean => row.file === "legislatie/cod-fiscal/art-2.md" && row.valid_to === null;
const hashed = (row: ArticleRow): ArticleRow => ({ ...row, sha256: createHash("sha256").update(row.text, "utf8").digest("hex") });

describe("packActs", () => {
  it("packs what the read back finds again, every consolidation of it", async () => {
    const { pointer, stored } = packed(rows);
    expect(await readBack(pointer, stored, rows)).toMatchObject({ consolidations: rows.consolidations.length });
  });

  it.each<readonly [string, Rows, RegExp]>([
    ["a listed unit without a text", articles((row) => (isSecond(row) ? [] : [row])), /art-2\.md is listed, and has 0 texts/],
    ["a unit with two texts on one day", articles((row) => (isSecond(row) ? [row, row] : [row])), /art-2\.md is listed, and has 2 texts/],
    ["a text that is not the one hashed", articles((row) => (isSecond(row) ? [{ ...row, text: `${row.text} altceva` }] : [row])), /not the one its sha256 is of/],
    ["a text without its title", articles((row) => (isSecond(row) ? [hashed({ ...row, text: "fara titlu" })] : [row])), /does not begin with its title/],
    ["a title of another article", articles((row) => (isSecond(row) ? [{ ...row, article: "3" }] : [row])), /is not the title of article 3/],
    ["an act without units", { ...rows, articles: rows.articles.filter((row) => row.code !== "oug-44-2008") }, /oug-44-2008 has no units/],
    ["a consolidation without units", { ...rows, consolidations: rows.consolidations.map((row) => (row.code === "oug-44-2008" ? { ...row, units: [] } : row)) }, /lists no units/],
    ["a unit listed twice", { ...rows, consolidations: rows.consolidations.map((row) => (row.code === "oug-44-2008" ? { ...row, units: [...row.units, ...row.units] } : row)) }, /lists a unit twice/],
    ["an act without consolidations", { ...rows, consolidations: rows.consolidations.filter((row) => row.code !== "oug-44-2008") }, /has no consolidation/],
    ["a newest consolidation other than the act's", { ...rows, acts: rows.acts.map((act) => ({ ...act, consolidation: "2030-01-01" })) }, /acts\.parquet says 2030-01-01/],
    ["rows of an act that is not named", { ...rows, acts: rows.acts.slice(1) }, /does not name cod-fiscal/],
    ["two acts of one document", { ...rows, acts: rows.acts.map((act) => ({ ...act, document_id: 1 })) }, /one document id/],
    ["divisions of an unknown kind", { ...rows, consolidations: rows.consolidations.map((row) => (row.divisions === null ? row : { ...row, divisions: '[{"kind":"tom","label":"Tomul I","name":"","depth":0}]' })) }, /unknown kind, tom/],
  ])("refuses %s", (_, broken, message) => {
    expect(() => packActs(broken, "r")).toThrow(message);
  });

  it("warns of what the answers will say is missing", () => {
    const { warnings } = packActs(rows, "r");
    expect(warnings.join("\n")).toMatch(/list of consolidations is not recorded for 3 acts/);
    expect(warnings.join("\n")).toMatch(/cod-fiscal: listed by the portal and not held/);
  });

  it("leaves out a unit that its day's list does not have, as the list says, and warns", () => {
    const stray = articles((row) => (isSecond(row) ? [row, { ...row, file: "legislatie/cod-fiscal/art-2-bis.md" }] : [row]));
    const { warnings, parts } = packActs(stray, "r");
    expect(warnings.join("\n")).toContain("art-2-bis.md");
    const now = JSON.parse(new TextDecoder().decode(parts.find((part) => part.name === "cod-fiscal/now")?.bytes)) as { units: unknown[] };
    expect(now.units).toHaveLength(rows.consolidations.find((row) => row.code === "cod-fiscal" && row.consolidation === "2026-10-25")?.units.length ?? -1);
  });
});

describe("readBack", () => {
  it("refuses a pack that gives back another text than the rows have", async () => {
    const { pointer, stored } = packed(rows);
    const other = articles((row) => (isSecond(row) ? [{ ...row, text: `${row.text} altceva` }] : [row]));
    await expect(readBack(pointer, stored, other)).rejects.toThrow(/art-2\.md is read back as another text/);
  });

  // The rows of the consolidations that recorded what they have besides their units, changed one field at a time.
  const recorded = (change: (row: Rows["consolidations"][number]) => Partial<Rows["consolidations"][number]>): Rows => ({
    ...rows,
    consolidations: rows.consolidations.map((row) => (row.passages === null ? row : { ...row, ...change(row) })),
  });
  const passages = (row: Rows["consolidations"][number], text: string) => JSON.stringify((JSON.parse(row.passages ?? "[]") as object[]).map((passage) => ({ ...passage, text })));
  it.each<readonly [string, Rows, RegExp]>([
    ["another title", recorded(() => ({ title: "ALT TITLU" })), /another title than/],
    ["another form", recorded((row) => ({ form: row.form === "basic" ? "consolidated" : "basic" })), /another form than/],
    ["another preamble", recorded(() => ({ preamble: "ALT TEXT" })), /another preamble than/],
    ["no divisions", recorded(() => ({ divisions: "[]" })), /another set of divisions than/],
    ["another text between the points", recorded((row) => ({ passages: passages(row, "ALT TEXT") })), /another passage at points position \d+ than/],
    ["all of these at once", recorded((row) => ({ preamble: "ALT TEXT", divisions: "[]", passages: passages(row, "ALT TEXT") })), /2026-10-25: the pack gives back another preamble than the dataset has/],
  ])("refuses a pack that gives back %s than the rows have", async (_, other, message) => {
    const { pointer, stored } = packed(rows);
    await expect(readBack(pointer, stored, other)).rejects.toThrow(message);
  });
});

describe("unitOf", () => {
  it("gives a point its number and a dot as its label, as nearly every page writes it", () => {
    // Three points of the Normele metodologice the portal labels without a dot (page 174823), and one it labels "19.":
    // the dataset records no label, so all four get the dot (a known difference of three points).
    for (const number of ["19^1", "102^1", "120", "19"]) {
      const title = `Titlul V, Capitolul III, punctul ${number}`;
      const text = `${title}\n\nAbrogat.`;
      const row: ArticleRow = { code: "norme-cod-fiscal", kind: "point", article: number, path: ["Titlul V", "Capitolul III"], valid_from: "2018-05-25", valid_to: null, title, text, notes: [], sha256: createHash("sha256").update(text, "utf8").digest("hex"), file: "f.md" };
      expect(unitOf(row)).toMatchObject({ kind: "point", number, label: `${number}.`, text: "Abrogat." });
    }
  });
});

describe("fewerThan", () => {
  it("names what the copy being served has more of", () => {
    expect(fewerThan({ source: { acts: 56, consolidations: 855 } }, { acts: 55, consolidations: 860 })).toBe("55 acts, and the copy being served has 56");
    expect(fewerThan({ source: { acts: 56, consolidations: 855 } }, { acts: 57, consolidations: 855 })).toBeUndefined();
    expect(fewerThan(undefined, { acts: 1, consolidations: 1 })).toBeUndefined();
  });
});

describe("readRows", () => {
  type ColumnType = "text" | "day" | "time" | "integer" | "texts";
  /** A Parquet file with the types the dataset has. */
  const file = (columns: readonly (readonly [name: string, type: ColumnType, data: unknown[]])[]): Uint8Array => {
    const writer = new ByteWriter();
    const list = (name: string): SchemaElement[] => [{ name, repetition_type: "OPTIONAL", converted_type: "LIST", num_children: 1 }, { name: "list", repetition_type: "REPEATED", num_children: 1 }, { name: "element", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "OPTIONAL" }];
    const types: Record<ColumnType, (name: string) => SchemaElement[]> = {
      text: (name: string) => [{ name, type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "OPTIONAL" }],
      day: (name: string) => [{ name, type: "INT32", converted_type: "DATE", repetition_type: "OPTIONAL" }],
      time: (name: string) => [{ name, type: "INT64", converted_type: "TIMESTAMP_MILLIS", repetition_type: "OPTIONAL" }],
      integer: (name: string) => [{ name, type: "INT32", repetition_type: "OPTIONAL" }],
      texts: list,
    };
    parquetWrite({ writer, columnData: columns.map(([name, , data]) => ({ name, data })), schema: [{ name: "root", num_children: columns.length }, ...columns.flatMap(([name, type]): SchemaElement[] => types[type](name))] });
    return new Uint8Array(writer.getBuffer());
  };
  const date = (text: string | null): Date | null => (text === null ? null : new Date(text));
  const column = <T>(from: readonly T[], of: (row: T) => unknown): unknown[] => from.map(of);
  const files = (acts = rows.acts): Record<DatasetFile, Uint8Array> => ({
    acts: file([
      ["code", "text", column(acts, (r) => r.code)],
      ["name", "text", column(acts, (r) => r.name)],
      ["act", "text", column(acts, (r) => r.act)],
      ["consolidation", "day", column(acts, (r) => date(r.consolidation))],
      ["document_id", "integer", column(acts, (r) => r.document_id)],
      ["checked_at", "time", column(acts, (r) => date(r.checked_at))],
    ]),
    consolidations: file([
      ["code", "text", column(rows.consolidations, (r) => r.code)],
      ["consolidation", "day", column(rows.consolidations, (r) => date(r.consolidation))],
      ["document_id", "integer", column(rows.consolidations, (r) => r.document_id)],
      ["title", "text", column(rows.consolidations, (r) => r.title)],
      ["preamble", "text", column(rows.consolidations, (r) => r.preamble)],
      ["units", "texts", column(rows.consolidations, (r) => r.units)],
      ["divisions", "text", column(rows.consolidations, (r) => r.divisions)],
      ["passages", "text", column(rows.consolidations, (r) => r.passages)],
      ["form", "text", column(rows.consolidations, (r) => r.form)],
      ["versions", "text", column(rows.consolidations, (r) => r.versions)],
    ]),
    articles: file([
      ["code", "text", column(rows.articles, (r) => r.code)],
      ["kind", "text", column(rows.articles, (r) => r.kind)],
      ["article", "text", column(rows.articles, (r) => r.article)],
      ["path", "texts", column(rows.articles, (r) => r.path)],
      ["valid_from", "day", column(rows.articles, (r) => date(r.valid_from))],
      ["valid_to", "day", column(rows.articles, (r) => date(r.valid_to))],
      ["title", "text", column(rows.articles, (r) => r.title)],
      ["text", "text", column(rows.articles, (r) => r.text)],
      ["notes", "texts", column(rows.articles, (r) => r.notes)],
      ["sha256", "text", column(rows.articles, (r) => r.sha256)],
      ["file", "text", column(rows.articles, (r) => r.file)],
    ]),
  });
  const reading = (from: Record<DatasetFile, Uint8Array>) => readRows({ revision: "r", read: async (name) => from[name] });

  it("reads the three files as they were written", async () => {
    expect(await reading(files())).toEqual(rows);
  });

  it("refuses a null where the dataset promises a value", async () => {
    await expect(reading(files(rows.acts.map((act) => ({ ...act, name: null as unknown as string }))))).rejects.toThrow(/legislatie\/acts\.parquet: row 0 has no text in name/);
  });
});

/**
 * The last check of a build: the pack just written is opened with the Worker's own reader, and every consolidation of
 * every act is read from it and compared with the dataset's rows, text by text. A pack that does not give back what it
 * was made from is never published.
 */
import { type DataBucket, type DataPointer, openDataPack } from "@foreverworks/mcp-kit/worker";

import { disagreements } from "../src/domain/held.js";
import type { LegalDocument } from "../src/domain/types.js";
import { makeHeldDocuments, openHoldings } from "../src/infra/heldDocuments.js";
import type { ArticleRow, ConsolidationRow, Rows } from "./dataset.js";
import { ownOf } from "./packActs.js";

/** One stored object as a bucket that has only it. */
export const bucketOver = (key: string, bytes: Uint8Array): DataBucket => ({
  get: async (asked, options) => {
    if (asked !== key) return null;
    const { offset, length } = options?.range ?? { offset: 0, length: bytes.length };
    return { body: new Blob([bytes.slice(offset, offset + length)]).stream(), size: bytes.length, etag: "one" };
  },
});

/** A unit as the dataset's row has it: what must be equal, joined. */
const flat = (kind: string, article: string, title: string, text: string, path: readonly string[], notes: readonly string[]): string => JSON.stringify([kind, article, `${title}\n\n${text}`, path, notes]);
const unitIn = (row: ArticleRow): string => flat(row.kind, row.article, row.title, row.text.slice(row.title.length + 2), row.path, row.notes);
const unitsIn = (doc: LegalDocument): readonly string[] => [
  ...doc.articles.map((a) => flat("article", a.number, a.heading === "" ? a.label : `${a.label} - ${a.heading}`, a.text, a.path, a.notes)),
  ...doc.points.filter((p) => p.kind === "point").map((p) => flat("point", p.number, [...p.path, `punctul ${p.number}`].join(", "), p.text, p.path, p.notes)),
  ...doc.annexes.filter((a) => a.label !== "").map((a) => flat("annex", a.label, a.name === "" ? a.label : `${a.label} - ${a.name}`, a.text, a.path, a.notes)),
];

/**
 * What a consolidation's row records besides its units (title, form, preamble, divisions, passages), compared with the
 * document read back: the first difference, or undefined when there is none or the row records none of it.
 */
const besidesDiffer = (row: ConsolidationRow, doc: LegalDocument): string | undefined => {
  const own = ownOf(row);
  if (own === null) return undefined;
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  if (doc.title !== own.title) return "title";
  if (doc.form.kind !== own.form || (doc.form.kind === "consolidated" && doc.form.consolidatedOn !== row.consolidation)) return "form";
  if (doc.preamble !== own.preamble) return "preamble";
  if (!same(doc.outline, own.divisions)) return "set of divisions";
  for (const passage of own.passages) {
    const { position, text, notes, path } = passage;
    const read =
      passage.list === "points"
        ? ((p) => p && { kind: p.kind, number: p.number, label: p.label, text: p.text, notes: p.notes, path: p.path })(doc.points[position])
        : ((a) => a && { label: a.label, name: a.name, text: a.text, notes: a.notes, path: a.path })(doc.annexes[position]);
    const expected = passage.list === "points" ? { kind: passage.kind === "point" ? "point" : "text", number: passage.number, label: passage.label, text, notes, path } : { label: passage.label, name: passage.name, text, notes, path };
    if (!same(read, expected)) return `passage at ${passage.list} position ${position}`;
  }
  return undefined;
};

/** Reads every consolidation back and compares it; returns how many, and what the acts' divisions and parts disagree on. */
export const readBack = async (pointer: DataPointer, stored: Uint8Array, rows: Rows): Promise<{ readonly consolidations: number; readonly warnings: readonly string[] }> => {
  const holdings = await openHoldings(await openDataPack(bucketOver(pointer.key ?? "", stored), pointer));
  const followed = async () => ({ value: holdings, pointer });
  const documents = makeHeldDocuments({ follower: { current: followed, renew: followed }, now: Date.now });
  const files = new Map<string, ArticleRow[]>();
  for (const row of rows.articles) {
    const name = `${row.code}/${row.file.slice(row.file.lastIndexOf("/") + 1)}`;
    const versions = files.get(name);
    if (versions === undefined) files.set(name, [row]);
    else versions.push(row);
  }
  const warnings: string[] = [];
  let consolidations = 0;
  for (const act of holdings.register.acts) {
    const base = await documents.read(act.docId);
    const problems = disagreements(base.doc);
    if (problems.length > 0) warnings.push(`${act.key}: ${problems.join("; ")}`);
    for (const row of rows.consolidations.filter(({ code }) => code === act.key)) {
      const where = `${act.key} on ${row.consolidation}`;
      const { doc } = await documents.at({ act: base.doc }, { docId: row.document_id, consolidatedOn: row.consolidation });
      const expected = row.units.map((file) => {
        const version = files.get(`${act.key}/${file}`)?.find(({ valid_from: from, valid_to: to }) => from <= row.consolidation && (to === null || to > row.consolidation));
        if (version === undefined) throw new Error(`${where}: ${file} has no row`);
        return unitIn(version);
      });
      const passages = row.passages === null ? 0 : (JSON.parse(row.passages) as unknown[]).length;
      const read = unitsIn(doc);
      const different = expected.findIndex((unit, index) => unit !== read[index]);
      if (different !== -1) throw new Error(`${where}: ${row.units[different]} is read back as another text`);
      const parts = doc.articles.length + doc.points.length + doc.annexes.length;
      if (read.length !== expected.length || parts !== expected.length + passages) throw new Error(`${where}: ${expected.length} units and ${passages} passages are read back as ${parts} parts`);
      const differs = besidesDiffer(row, doc);
      if (differs !== undefined) throw new Error(`${where}: the pack gives back another ${differs} than the dataset has`);
      consolidations += 1;
    }
  }
  return { consolidations, warnings };
};

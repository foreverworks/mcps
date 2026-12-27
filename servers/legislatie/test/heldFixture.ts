/**
 * The dataset's rows (scripts/dataset.ts), made for the tests and the Worker smoke from the captured portal pages in
 * test/fixtures, by the dataset's own rules (foreverworks/surse-oficiale-ro, dataset/README.md): one letter for ș and
 * ț, plain spaces and hyphens, no indentation; a file for each article, numbered point and labelled annex, a new
 * version of it when its text changes; the rest of a page kept beside its consolidation.
 *
 * What it holds, and why:
 * - cod-fiscal: the page of 2026-10-25 and the one of 2026-10-18, real, and an earlier one of 2026-01-01 made from
 *   the latter, with another text of article 2 and no article 8^1. The portal lists 93 consolidations, so most are not held.
 * - norme-cod-fiscal: points, a passage between them, an annex with a table; and an invented earlier text of
 *   2026-02-02, for which nothing but its units was recorded.
 * - decret-1212-2009: an act never consolidated.
 * - oug-44-2008, omf-1365-2021 and omf-1365-2021-procedura: a few invented words each, with nothing recorded but
 *   their units; the last two share a number.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeDataPack } from "@foreverworks/mcp-kit";
import { type DataBucket, type DataPointer, followPointer, openDataPack, parsePointer } from "@foreverworks/mcp-kit/worker";

import type { ActRow, ArticleRow, ConsolidationRow, Rows } from "../scripts/dataset.js";
import { packActs } from "../scripts/packActs.js";
import type { LegalDocument } from "../src/domain/types.js";
import { type HeldDeps, makeHeldCopy, makeHeldDocuments, openHoldings } from "../src/infra/heldDocuments.js";
import { PACK_FORMAT } from "../src/infra/pack.js";
import { documentOf, parsedFixture } from "./support.js";

export const CHECKED = "2026-12-27T00:40:00.000Z";
/** An hour after the copy was last compared with the portal. */
export const NOW = Date.parse(CHECKED) + 3_600_000;

const LETTERS: Readonly<Record<string, string>> = { Ş: "Ș", ş: "ș", Ţ: "Ț", ţ: "ț", "\u00a0": " ", "–": "-", "—": "-" };
const letters = (text: string): string => text.replace(/[ŞşŢţ\u00a0–—]/g, (c) => LETTERS[c] ?? c);
const oneLine = (text: string): string => letters(text).replace(/\s+/g, " ").trim();
const body = (text: string): string =>
  letters(text)
    .replace(/^[ \t]+/gm, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
const notes = (list: readonly string[]): readonly string[] => list.map(body).filter((note) => note !== "");

/** A parsed page with the dataset's letters and layout: what the copy must give back for it. */
export const normalised = (doc: LegalDocument): LegalDocument => ({
  ...doc,
  title: letters(doc.title),
  preamble: body(doc.preamble),
  outline: doc.outline.map((d) => ({ ...d, label: letters(d.label), name: letters(d.name) })),
  articles: doc.articles.map((a) => ({ ...a, label: letters(a.label), heading: oneLine(a.heading), text: body(a.text), notes: notes(a.notes), path: a.path.map(letters) })),
  // The dataset keeps a numbered point's number, not its label: the copy gives the number and a dot as its label.
  points: doc.points.map((p) => ({ ...p, label: p.kind === "point" && p.number !== "" ? `${p.number}.` : letters(p.label), text: body(p.text), notes: notes(p.notes), path: p.path.map(letters) })),
  annexes: doc.annexes.map((a) => ({ ...a, label: letters(a.label).trim(), name: oneLine(a.name), text: body(a.text), notes: notes(a.notes), path: a.path.map(letters) })),
});

type Consolidated = { readonly date: string; readonly docId: number; readonly doc: LegalDocument; /** Whether the parts that are no units were recorded. */ readonly recorded: boolean };
export type ActFixture = { readonly code: string; readonly name: string; readonly act: string; readonly docId: number; /** Oldest first. */ readonly texts: readonly Consolidated[]; readonly checkedAt?: string | null };

type Unit = Pick<ArticleRow, "kind" | "article" | "path" | "title" | "text" | "notes" | "sha256">;

const unitsOf = (raw: LegalDocument): readonly (readonly [file: string, unit: Unit])[] => {
  const doc = normalised(raw);
  const unit = (kind: string, article: string, title: string, part: { readonly path: readonly string[]; readonly text: string; readonly notes: readonly string[] }): Unit => {
    const text = `${title}\n\n${part.text}`;
    return { kind, article, path: part.path, title, text, notes: part.notes, sha256: createHash("sha256").update(text, "utf8").digest("hex") };
  };
  const slug = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return [
    ...doc.articles.map((a) => [`art-${slug(a.number)}.md`, unit("article", a.number, a.heading === "" ? a.label : `${a.label} - ${a.heading}`, a)] as const),
    ...doc.points.filter((p) => p.kind === "point").map((p) => [`${slug([...p.path, "pct", p.number].join(" "))}.md`, unit("point", p.number, [...p.path, `punctul ${p.number}`].join(", "), p)] as const),
    ...doc.annexes.filter((a) => a.label !== "").map((a) => [`${slug([...a.path, a.label].join(" "))}.md`, unit("annex", a.label, a.name === "" ? a.label : `${a.label} - ${a.name}`, a)] as const),
  ];
};

const besides = (raw: LegalDocument): Pick<ConsolidationRow, "title" | "preamble" | "divisions" | "passages" | "form" | "versions"> => {
  const doc = normalised(raw);
  return {
    title: doc.title,
    preamble: doc.preamble,
    divisions: JSON.stringify(doc.outline),
    passages: JSON.stringify([
      ...doc.points.flatMap((p, position) => (p.kind === "point" ? [] : [{ list: "points", position, kind: p.kind, number: p.number, label: p.label, name: "", path: p.path, text: p.text, notes: p.notes }])),
      ...doc.annexes.flatMap((a, position) => (a.label !== "" ? [] : [{ list: "annexes", position, kind: "annex", number: "", label: "", name: a.name, path: a.path, text: a.text, notes: a.notes }])),
    ]),
    form: doc.form.kind,
    versions: JSON.stringify(doc.versions.map((v) => ({ document_id: v.docId, consolidated_on: v.consolidatedOn }))),
  };
};
const NOTHING = { title: null, preamble: null, divisions: null, passages: null, form: null, versions: null };

/** The rows the dataset would have for these acts. */
export const rowsOf = (acts: readonly ActFixture[]): Rows => {
  const articles: ArticleRow[] = [];
  const consolidations: ConsolidationRow[] = [];
  for (const { code, texts } of acts) {
    const open = new Map<string, number>();
    for (const { date, docId, doc, recorded } of texts) {
      const units = unitsOf(doc);
      const there = new Set(units.map(([file]) => file));
      const close = (file: string): void => {
        const at = open.get(file);
        const row = at === undefined ? undefined : articles[at];
        if (at !== undefined && row !== undefined) articles[at] = { ...row, valid_to: date };
        open.delete(file);
      };
      for (const file of [...open.keys()]) if (!there.has(file)) close(file);
      for (const [file, unit] of units) {
        const before = articles[open.get(file) ?? -1];
        if (before !== undefined && JSON.stringify([before.text, before.path, before.notes]) === JSON.stringify([unit.text, unit.path, unit.notes])) continue;
        close(file);
        open.set(file, articles.push({ code, ...unit, valid_from: date, valid_to: null, file: `legislatie/${code}/${file}` }) - 1);
      }
      consolidations.push({ code, consolidation: date, document_id: docId, units: units.map(([file]) => file), ...(recorded ? besides(doc) : NOTHING) });
    }
  }
  return {
    acts: acts.map(({ code, name, act, docId, texts, checkedAt }): ActRow => ({ code, name, act, consolidation: texts.at(-1)?.date ?? "", document_id: docId, checked_at: checkedAt === undefined ? CHECKED : checkedAt })),
    consolidations,
    articles,
  };
};

const FISCAL = 171282;
export const fiscalNow = parsedFixture("cod-fiscal-315385", FISCAL);
export const fiscalThen = parsedFixture("cod-fiscal-314311", 314311);
/** An invented earlier text: another article 2, and no 8^1. */
export const fiscalFirst: LegalDocument = {
  ...fiscalThen,
  articles: fiscalThen.articles.filter((a) => a.number !== "8^1").map((a) => (a.number === "2" ? { ...a, text: "(1) Textul articolului 2 de la 1 ianuarie 2026." } : a)),
};
export const norms = parsedFixture("norme-cod-fiscal-174823", 174823);
/** An invented earlier text, without the passage between the points and with other words in the first of them. */
export const normsThen: LegalDocument = {
  ...norms,
  points: norms.points.filter((p) => p.kind === "point").map((p, ordinal) => ({ ...p, ordinal, text: ordinal === 0 ? "Textul punctului 1 de la 2 februarie 2026." : p.text })),
};
export const decree = parsedFixture("decret-109879", 109879);

const small = (docId: number, words: string): LegalDocument => ({ ...documentOf([{ number: "1", text: words }, { number: "2", text: "Prezentul act se publică în Monitorul Oficial al României." }]), docId });

export const ACTS: readonly ActFixture[] = [
  {
    code: "cod-fiscal",
    name: "Codul fiscal",
    act: "Legea nr. 227/2015",
    docId: FISCAL,
    texts: [
      { date: "2026-01-01", docId: 305001, doc: fiscalFirst, recorded: false },
      { date: "2026-10-18", docId: 314311, doc: fiscalThen, recorded: false },
      { date: "2026-10-25", docId: 315385, doc: fiscalNow, recorded: true },
    ],
  },
  {
    code: "norme-cod-fiscal",
    name: "Normele metodologice de aplicare a Codului fiscal",
    act: "HG nr. 1/2016",
    docId: 174823,
    texts: [
      // Recorded under the act's own id, as consolidations read while they were the newest were.
      { date: "2026-02-02", docId: 174823, doc: normsThen, recorded: false },
      { date: "2026-03-31", docId: 174823, doc: norms, recorded: true },
    ],
  },
  { code: "decret-1212-2009", name: "Decretul de promulgare a Codului civil", act: "Decretul nr. 1.212/2009", docId: 109879, texts: [{ date: "2009-07-17", docId: 109879, doc: decree, recorded: true }] },
  { code: "oug-44-2008", name: "OUG privind PFA, întreprinderile individuale și familiale", act: "OUG nr. 44/2008", docId: 91808, texts: [{ date: "2022-11-26", docId: 91808, doc: small(91808, "Activitățile economice pot fi desfășurate de persoanele fizice."), recorded: false }] },
  { code: "omf-1365-2021", name: "Ordinul privind procedura RO e-Factura", act: "OMF nr. 1365/2021", docId: 248301, texts: [{ date: "2022-07-15", docId: 248301, doc: small(248301, "Se aprobă procedura."), recorded: false }] },
  { code: "omf-1365-2021-procedura", name: "Procedura RO e-Factura", act: "OMF nr. 1365/2021, procedura", docId: 257137, texts: [{ date: "2022-07-15", docId: 257137, doc: small(257137, "Factura electronică se transmite."), recorded: false }] },
];

/** The rows packed as the scheduled job packs them: the stored object, and the pointer that names it. */
export const packed = (rows: Rows, key = "legislatie/blue.json.gz", revision = "test"): { readonly pointer: DataPointer; readonly pointerText: string; readonly stored: Uint8Array } => {
  const dir = mkdtempSync(join(tmpdir(), "legislatie-pack-"));
  try {
    const source = { dataset: "foreverworks/surse-oficiale-ro", revision, acts: rows.acts.length, consolidations: rows.consolidations.length, checked_at: CHECKED };
    const written = writeDataPack({ dir, server: "legislatie", format: PACK_FORMAT, ext: "json", parts: packActs(rows, revision).parts, source, builtAt: new Date(CHECKED) });
    const pointerText = JSON.stringify({ ...(JSON.parse(readFileSync(written.pointerPath, "utf8")) as object), key });
    return { pointer: parsePointer(pointerText), pointerText, stored: new Uint8Array(readFileSync(written.objectPath)) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** A bucket of the objects in `objects`, with the reads it answered. */
export const bucketOf = (objects: Map<string, Uint8Array>): DataBucket & { readonly reads: string[] } => {
  const reads: string[] = [];
  return {
    reads,
    get: async (key, options) => {
      const bytes = objects.get(key);
      if (bytes === undefined) return null;
      reads.push(key);
      const { offset, length } = options?.range ?? { offset: 0, length: bytes.length };
      return { body: new Blob([bytes.slice(offset, offset + length)]).stream(), size: bytes.length, etag: createHash("sha256").update(bytes).digest("hex") };
    },
  };
};

/** The hosted server's sources over the packed rows, as the Worker makes them. */
export const heldWorld = (rows: Rows = rowsOf(ACTS), now: () => number = () => NOW) => {
  const { pointerText, stored } = packed(rows);
  const objects = new Map([["legislatie/blue.json.gz", stored], ["legislatie/current.json", new TextEncoder().encode(pointerText)]]);
  const bucket = bucketOf(objects);
  const follower = followPointer({ server: "legislatie", formats: [PACK_FORMAT], load: async (from, pointer) => openHoldings(await openDataPack(from, pointer)) });
  follower.bind(bucket);
  const deps: HeldDeps = { follower, now };
  /** Puts another build in place of the one served, in the same slot, as two builds later. */
  const replace = (with_: Rows): void => {
    const next = packed(with_, "legislatie/blue.json.gz", "next");
    objects.set("legislatie/blue.json.gz", next.stored);
    objects.set("legislatie/current.json", new TextEncoder().encode(next.pointerText));
  };
  return { bucket, objects, follower, documents: makeHeldDocuments(deps), copy: makeHeldCopy(deps), replace };
};

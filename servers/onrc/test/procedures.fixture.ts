/**
 * The dataset's `onrc/requirements.parquet`, written for the tests: a small
 * file in the documented columns, with invented values. Built in memory by
 * the same writer family the reader belongs to, so no binary is committed; run
 * `npx tsx test/procedures.fixture.ts <path>` to write the file out and open
 * it in any Parquet tool.
 *
 * What it holds, and why:
 * - srl / sedii-secundare, current: the owners' association's aviz and the
 *   neighbours' consent (form 11-10-160, "daca-este-cazul"), the shapes the
 *   real documents lists take.
 * - srl / sedii-secundare, superseded: an older, shorter version of it.
 * - srl / schimbare-sediu-social, current: a second operation for the entity.
 * - pfa / inregistrare-pfa, current: another entity type, with fees and notes.
 */
import { writeFileSync } from "node:fs";

import { parquetWriteBuffer, schemaFromColumnData } from "hyparquet-writer";

export type FixtureDocument = {
  readonly text: string;
  readonly condition: string;
  readonly case?: string;
  readonly forms: readonly { readonly code?: string; readonly label: string; readonly url: string; readonly file?: string }[];
  readonly details: readonly string[];
  readonly models: readonly string[];
};

export type FixtureRow = {
  readonly entity: string;
  readonly operation: string;
  readonly title: string;
  readonly source_url: string;
  readonly read_from: string | null;
  readonly observed_at: Date;
  readonly replaced_at: Date | null;
  readonly documents: readonly FixtureDocument[];
  readonly fees: readonly string[];
  readonly legal_basis: readonly string[];
  readonly notes: readonly string[];
  readonly text: string;
  readonly sha256: string;
  readonly git_commit: string;
  readonly file: string;
};

const day = (iso: string): Date => new Date(`${iso}T00:00:00Z`);

const SEDIU_URL = "https://example.org/onrc/srl/sedii-secundare";

export const SEDIU_DOCUMENTS: readonly FixtureDocument[] = [
  { text: "Cererea de inregistrare a mentiunii", condition: "always", forms: [{ code: "11-10-100", label: "Cerere de inregistrare mentiuni", url: "https://example.org/onrc/forms/cerere.pdf", file: "onrc/forms/cerere.pdf" }], details: [], models: [] },
  { text: "Hotararea asociatilor privind infiintarea sediului secundar", condition: "always", forms: [], details: [], models: ["https://example.org/onrc/models/hotarare-asociati.docx"] },
  { text: "Dovada detinerii legale a spatiului", condition: "always", forms: [], details: ["https://example.org/onrc/details/dovada-spatiu"], models: [] },
  {
    text: "Avizul asociatiei de proprietari",
    condition: "dupa-caz",
    case: "spatiul se afla intr-un imobil cu asociatie de proprietari",
    forms: [],
    details: [],
    models: [],
  },
  {
    text: "Acordul vecinilor",
    condition: "daca-este-cazul",
    case: "spatiul este un apartament intr-un imobil fara asociatie de proprietari",
    forms: [{ code: "11-10-160", label: "Declaratie privind acordul vecinilor", url: "https://example.org/onrc/forms/11-10-160.pdf", file: "onrc/forms/11-10-160.pdf" }],
    details: [],
    models: [],
  },
];

const rows: readonly FixtureRow[] = [
  {
    entity: "srl",
    operation: "sedii-secundare",
    title: "Infiintarea unui sediu secundar (sucursala, agentie, punct de lucru)",
    source_url: SEDIU_URL,
    read_from: "https://example.org/onrc/srl/sedii-secundare/documente",
    observed_at: day("2026-12-10"),
    replaced_at: null,
    documents: SEDIU_DOCUMENTS,
    fees: ["Taxa de inregistrare a mentiunii: 100 lei"],
    legal_basis: ["Legea 26/1990, art. 4", "Legea 359/2004"],
    notes: ["Cererea se depune la oficiul registrului comertului din judetul sediului secundar."],
    text: "# Sediu secundar (SRL)\n",
    sha256: "a".repeat(64),
    git_commit: "1".repeat(40),
    file: "onrc/srl/sedii-secundare.md",
  },
  {
    entity: "srl",
    operation: "sedii-secundare",
    title: "Infiintarea unui sediu secundar",
    source_url: SEDIU_URL,
    read_from: null,
    observed_at: day("2026-06-01"),
    replaced_at: day("2026-12-10"),
    documents: SEDIU_DOCUMENTS.slice(0, 3),
    fees: [],
    legal_basis: [],
    notes: [],
    text: "# Sediu secundar (SRL), older\n",
    sha256: "b".repeat(64),
    git_commit: "2".repeat(40),
    file: "onrc/srl/sedii-secundare.md",
  },
  {
    entity: "srl",
    operation: "schimbare-sediu-social",
    title: "Schimbarea sediului social",
    source_url: "https://example.org/onrc/srl/schimbare-sediu-social",
    read_from: null,
    observed_at: day("2026-12-09"),
    replaced_at: null,
    documents: [{ text: "Cererea de inregistrare a mentiunii", condition: "always", forms: [], details: [], models: [] }],
    fees: [],
    legal_basis: [],
    notes: [],
    text: "# Schimbarea sediului social\n",
    sha256: "c".repeat(64),
    git_commit: "3".repeat(40),
    file: "onrc/srl/schimbare-sediu-social.md",
  },
  {
    entity: "pfa",
    operation: "inregistrare-pfa",
    title: "Inregistrarea unei persoane fizice autorizate",
    source_url: "https://example.org/onrc/pfa/inregistrare",
    read_from: null,
    observed_at: day("2026-12-08"),
    replaced_at: null,
    documents: [
      { text: "Declaratia pe propria raspundere privind sediul", condition: "always", forms: [{ label: "Declaratie sediu", url: "https://example.org/onrc/forms/declaratie-sediu.pdf" }], details: [], models: [] },
      { text: "Dovada calificarii profesionale", condition: "dupa-caz", case: "activitatea cere o calificare", forms: [], details: [], models: [] },
    ],
    fees: ["Taxa de inregistrare: 0 lei"],
    legal_basis: ["OUG 44/2008"],
    notes: ["Se poate depune si online."],
    text: "# Inregistrare PFA\n",
    sha256: "d".repeat(64),
    git_commit: "4".repeat(40),
    file: "onrc/pfa/inregistrare-pfa.md",
  },
];

/** The file's bytes. `extra` rows are added after the fixed ones (a newer revision's content). */
export const proceduresParquet = (extra: readonly FixtureRow[] = [], base: readonly FixtureRow[] = rows): Uint8Array => {
  const all = [...base, ...extra];
  const text = (name: keyof FixtureRow) => ({ name, data: all.map((r) => r[name] as string), type: "STRING" as const });
  const columnData: Parameters<typeof parquetWriteBuffer>[0]["columnData"] = [
        text("entity"),
        text("operation"),
        text("title"),
        text("source_url"),
        { name: "read_from", data: all.map((r) => r.read_from), type: "STRING" as const },
        { name: "observed_at", data: all.map((r) => r.observed_at) },
        { name: "replaced_at", data: all.map((r) => r.replaced_at) },
        { name: "documents", data: all.map((r) => JSON.stringify(r.documents)), type: "STRING" },
        { name: "fees", data: all.map((r) => [...r.fees]) },
        { name: "legal_basis", data: all.map((r) => [...r.legal_basis]) },
        { name: "notes", data: all.map((r) => [...r.notes]) },
        text("text"),
        text("sha256"),
        text("git_commit"),
        text("file"),
  ];
  // The dates are DATE columns, as the pipeline writes them: the writer guesses a timestamp unless told.
  const date = (name: string) => ({ name, type: "INT32" as const, converted_type: "DATE" as const, repetition_type: "OPTIONAL" as const });
  const schema = schemaFromColumnData({ columnData, schemaOverrides: { observed_at: date("observed_at"), replaced_at: date("replaced_at") } });
  return new Uint8Array(parquetWriteBuffer({ columnData: columnData.map(({ name, data }) => ({ name, data })), schema }));
};

export const fixtureRows = rows;

if (process.argv[1]?.endsWith("procedures.fixture.ts") && process.argv[2] !== undefined) writeFileSync(process.argv[2], proceduresParquet());

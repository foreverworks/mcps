import { DatabaseSync } from "node:sqlite";

import { drift, fail } from "../../domain/errors.js";
import { integerText } from "../../domain/indicators.js";
import { linesOf } from "../files.js";
import { type Progress, inBatches } from "./batches.js";

/**
 * The Ministry of Finance's financial statements, every year and kind of
 * filer, as one SQLite file.
 *
 * A data file is plain CSV, comma separated, no quotes: CUI, CAEN, then one
 * column per indicator (I1, I2, ...), whole lei, blank when not reported. A
 * statement is stored as its values joined by commas in the file's column
 * order, and the column codes and labels once per year and kind: 18 years of
 * about a million companies stay near a gigabyte that way.
 */

export type MfSheet = {
  readonly year: number;
  readonly kind: string;
  readonly path: string;
  /** Each indicator column's code and label; empty labels when the Ministry published no column list for it. */
  readonly labels: readonly { readonly code: string; readonly label: string }[];
  readonly source: string;
  readonly published: string;
};

export type MfMeta = { readonly fingerprint: string; readonly licences: string };

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE sheets (year INTEGER NOT NULL, kind TEXT NOT NULL, codes TEXT NOT NULL, labels TEXT NOT NULL, source TEXT NOT NULL, published TEXT NOT NULL, rows INTEGER NOT NULL, PRIMARY KEY (year, kind)) WITHOUT ROWID;
CREATE TABLE statements (cui INTEGER NOT NULL, year INTEGER NOT NULL, kind TEXT NOT NULL, caen TEXT, vals TEXT NOT NULL, PRIMARY KEY (cui, year, kind)) WITHOUT ROWID;
`;

export type DataHeader = {
  readonly width: number;
  readonly cui: number;
  readonly caen: number;
  /** A non-profit's own activity (CAENO in the 2008 to 2010 files), used when CAEN is 0. */
  readonly caenOwn: number;
  readonly codes: readonly { readonly code: string; readonly at: number }[];
  /** The first and last unquoted text column (DEN_CAEN, the activity's name), -1 when none. */
  readonly firstText: number;
  readonly lastText: number;
  /** The columns between the first and last text column that are not text. */
  readonly between: readonly number[];
};

/** The columns of a data file's header ("CUI,CAEN,I1,...,I20"), or undefined when it is not one. */
export const dataHeader = (line: string): DataHeader | undefined => {
  const cols = line.split(",").map((c) => c.trim().toUpperCase());
  const cui = cols.indexOf("CUI");
  const codes = cols.flatMap((c, at) => (/^I\d+$/.test(c) ? [{ code: c, at }] : []));
  if (cui === -1 || codes.length === 0) return undefined;
  const text = cols.flatMap((c, at) => (/^DEN_/.test(c) ? [at] : []));
  const firstText = text[0] ?? -1;
  const lastText = text.at(-1) ?? -1;
  const between = cols.flatMap((c, at) => (at > firstText && at < lastText && !/^DEN_/.test(c) ? [at] : []));
  return { width: cols.length, cui, caen: cols.indexOf("CAEN"), caenOwn: cols.indexOf("CAENO"), codes, firstText, lastText, between };
};

/**
 * A row's cell for a column. The text columns are not quoted, so an activity
 * name holding a comma adds fields: a column before the first text column is
 * read from the start, one after the last from the end, and the numbers
 * between two text columns are the fields there that are numbers or blank
 * (a name's pieces rarely are), when their count is right; else unknown.
 */
export const cellOf = (h: DataHeader, fields: readonly string[], at: number): string | undefined => {
  if (fields.length === h.width || h.firstText === -1 || at < h.firstText) return fields[at];
  if (at > h.lastText) return fields[fields.length - (h.width - at)];
  const i = h.between.indexOf(at);
  if (i === -1) return undefined;
  const middle = fields.slice(h.firstText + 1, fields.length - (h.width - h.lastText));
  const numbers = middle.filter((f) => /^\s*-?\d*\s*$/.test(f));
  if (numbers.length === h.between.length) return numbers[i];
  // A name cut off after its comma leaves an empty piece: when every candidate is blank, so is the value.
  return numbers.every((n) => n.trim() === "") ? "" : undefined;
};

/** A column list ("Cifra de afaceri neta;i13"), one per line, as code and label; CUI and CAEN lines are left out. */
export const specOf = (text: string): readonly { readonly code: string; readonly label: string }[] =>
  text.split(/\r?\n/).flatMap((line) => {
    const parts = line.split(";").map((p) => p.trim());
    const code = parts.find((p, i) => i > 0 && /^i\d+$/i.test(p));
    const label = parts[0] ?? "";
    return code === undefined || label === "" ? [] : [{ code: code.toUpperCase(), label }];
  });

export const buildMf = async (sheets: readonly MfSheet[], out: string, meta: MfMeta, progress: Progress = () => {}): Promise<void> => {
  // Not defensive: defensive mode (node:sqlite's default in current Node) ignores journal_mode = OFF, and a rebuild journalled
  // gigabytes. Older Node has no such option and is not defensive; its types do not name it, hence the variable.
  const options = { open: true, defensive: false };
  const db = new DatabaseSync(out, options);
  try {
    db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -200000;");
    db.exec(SCHEMA);
    const insert = db.prepare("INSERT OR REPLACE INTO statements (cui, year, kind, caen, vals) VALUES (?, ?, ?, ?, ?)");
    const sheet = db.prepare("INSERT OR REPLACE INTO sheets (year, kind, codes, labels, source, published, rows) VALUES (?, ?, ?, ?, ?, ?, ?)");
    let total = 0;
    let rejected = 0;
    for (const s of sheets) {
      let header: ReturnType<typeof dataHeader>;
      async function* rows(): AsyncGenerator<readonly string[]> {
        for await (const line of linesOf(s.path)) {
          if (header === undefined) {
            header = dataHeader(line) ?? fail(drift(`${s.source} does not start with a CUI,CAEN,I1,... header`));
            continue;
          }
          if (line.trim() !== "") yield line.split(",");
        }
      }
      const count = await inBatches(
        db,
        rows(),
        (fields) => {
          const cui = fields[header!.cui]?.trim() ?? "";
          if (!/^[1-9]\d{0,9}$/.test(cui)) {
            rejected++;
            return;
          }
          const h = header!;
          const vals = h.codes.map(({ at }) => {
            const raw = cellOf(h, fields, at)?.trim();
            if (raw === undefined) {
              rejected++;
              return "";
            }
            const value = integerText(raw);
            if (value === undefined && raw !== "") rejected++;
            return value ?? "";
          });
          const caenOf = (at: number): string | undefined => {
            const c = at === -1 ? "" : (cellOf(h, fields, at)?.trim() ?? "");
            return /^\d{1,4}$/.test(c) && Number(c) > 0 ? c.padStart(4, "0") : undefined;
          };
          insert.run(Number(cui), s.year, s.kind, caenOf(h.caen) ?? caenOf(h.caenOwn) ?? null, vals.join(","));
        },
        (n) => progress(`statements ${s.year} ${s.kind}`, total + n),
      );
      total += count;
      const codes = header?.codes.map((c) => c.code) ?? [];
      const byCode = new Map(s.labels.map((l) => [l.code, l.label]));
      sheet.run(s.year, s.kind, codes.join(","), JSON.stringify(codes.map((c) => byCode.get(c) ?? "")), s.source, s.published, count);
    }
    if (total === 0) fail(drift("no financial statement was read"));
    progress("indexing", total);
    db.exec(`CREATE TABLE latest (cui INTEGER PRIMARY KEY, year INTEGER NOT NULL, caen TEXT);
      INSERT INTO latest (cui, year, caen) SELECT cui, max(year), caen FROM statements GROUP BY cui;
      CREATE INDEX latest_caen ON latest (caen);
      ANALYZE;`);
    const setMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
    const entries: Record<string, string> = {
      source: "mf",
      fingerprint: meta.fingerprint,
      licences: meta.licences,
      built_at: new Date().toISOString(),
      statements: String(total),
      rejected_values: String(rejected),
    };
    for (const [k, v] of Object.entries(entries)) setMeta.run(k, v);
    db.exec("PRAGMA journal_mode = DELETE");
  } finally {
    db.close();
  }
};

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

import { drift, fail } from "../../domain/errors.js";
import { ftsQuery, wordsOf } from "../../domain/text.js";
import { d1TableName, type Source } from "../sql/port.js";
import { makeSqlFiles, type SqlFile } from "./sqlfiles.js";

/**
 * The two SQLite files the server builds (the register and the statements),
 * written as SQL a D1 database can import: one database, every table
 * unprefixed (`meta` becomes `onrc_meta` and `mf_meta`), no ATTACH.
 *
 * The files an import applies, in this order, plain SQL:
 * - `reset.sql`: drops every object, for an import into an idle database that
 *   holds an older build (nothing to drop is not an error);
 * - `schema.sql`: every table, as the build created it (read back from the
 *   files, so the build's own schema is the only copy), without indexes;
 * - `data-0001.sql`, `data-0002.sql`...: multi-row INSERTs, each statement
 *   under `maxStatementBytes` (D1 refuses a statement over 100 KB), one per
 *   line, tables in the order they were created, full-text rows with explicit
 *   rowids; a file is split before it passes `maxFileBytes`;
 * - `indexes.sql`: every index, after the data, so each is built once, then
 *   ANALYZE, the full-text optimize, and last the two meta tables, so a
 *   database a half-finished import left behind says it is not loaded.
 * No BEGIN or COMMIT anywhere: D1's import refuses them.
 *
 * `pointer.json` says what the import must have made: the sources' meta
 * (fingerprints included), the exact row count of every ordinary table, and a
 * full-text probe per search table (a contentless table cannot be counted).
 */

export const POINTER_FORMAT = "romania-companies/1";

/** D1 refuses a statement over 100 KB; stay under. */
const DEFAULT_STATEMENT_BYTES = 90_000;
/** D1's import takes a file up to 5 GiB; 2 GiB leaves room and keeps an import short. */
const DEFAULT_FILE_BYTES = 2 * 1024 ** 3;

export type ExportOptions = {
  /** The register's SQLite file, as the build wrote it. */
  readonly onrc: string;
  /** The statements' SQLite file. */
  readonly mf: string;
  readonly out: string;
  readonly maxFileBytes?: number;
  readonly maxStatementBytes?: number;
  readonly progress?: (stage: string, rows: number) => void;
  readonly now?: () => Date;
};

export type FtsProbe = { readonly table: string; readonly match: string; readonly count: number };

export type D1Pointer = {
  readonly format: typeof POINTER_FORMAT;
  readonly built_at: string;
  /** What each source was built from: its meta table, whole. */
  readonly source: Readonly<Record<Source, Readonly<Record<string, string>>>>;
  /** Rows in each ordinary table once imported, exactly (the full-text tables cannot be counted). */
  readonly counts: Readonly<Record<string, number>>;
  /** `SELECT count(*) FROM <table> WHERE <table> MATCH <match>` must answer `count`. */
  readonly probes: readonly FtsProbe[];
  /** In the order they are applied, after `reset.sql`. */
  readonly files: readonly SqlFile[];
};

type Table = {
  readonly source: Source;
  /** The name in the file. */
  readonly name: string;
  /** The name in D1. */
  readonly d1: string;
  readonly ddl: string;
  readonly columns: readonly string[];
  readonly virtual: boolean;
};

/** The full-text tables hold no text of their own: each is built from the column of the table it indexes, by that table's id. */
const FTS_OF: Readonly<Record<string, { readonly of: string; readonly column: string }>> = {
  firm_names: { of: "firms", column: "name" },
  people_names: { of: "people", column: "name" },
};

const quoted = (id: string): string => `"${id.replaceAll('"', '""')}"`;

const oneLine = (sql: string): string => sql.replace(/\s*\n\s*/g, " ").trim();

/** A table's statement on one line, with its name as D1 has it. */
const ddlFor = (sql: string, from: string, to: string): string => oneLine(sql).replace(new RegExp(`^(CREATE (?:VIRTUAL )?TABLE )${from}\\b`), `$1${to}`);

/** An SQL literal; a newline or a NUL is spelled out, so a statement stays one line. */
export const literal = (value: SQLOutputValue): string => {
  if (value === null) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : fail(drift(`cannot export the number ${value}`));
  if (typeof value === "bigint") return String(value);
  if (typeof value === "string") return `'${value.replaceAll("'", "''").replaceAll("\n", "'||char(10)||'").replaceAll("\r", "'||char(13)||'").replaceAll("\0", "'||char(0)||'")}'`;
  return fail(drift("cannot export a blob: the build writes none"));
};

const tablesOf = (db: DatabaseSync, source: Source, schema: string): Table[] => {
  const master = db.prepare(`SELECT type, name, sql FROM ${schema}.sqlite_master ORDER BY rowid`).all() as { type: string; name: string; sql: string | null }[];
  const virtual = master.filter((m) => m.type === "table" && /^CREATE VIRTUAL TABLE/i.test(m.sql ?? "")).map((m) => m.name);
  const shadow = (name: string): boolean => virtual.some((v) => name.startsWith(`${v}_`));
  return master
    .filter((m) => m.type === "table" && m.sql !== null && !m.name.startsWith("sqlite_") && !shadow(m.name))
    .map((m) => ({
      source,
      name: m.name,
      d1: d1TableName(source, m.name),
      ddl: ddlFor(m.sql!, m.name, d1TableName(source, m.name)),
      columns: (db.prepare(`SELECT name FROM pragma_table_info(?, ?)`).all(m.name, schema) as { name: string }[]).map((c) => c.name),
      virtual: virtual.includes(m.name),
    }));
};

const indexesOf = (db: DatabaseSync, source: Source, schema: string): string[] =>
  (db.prepare(`SELECT name, tbl_name, sql FROM ${schema}.sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY rowid`).all() as { name: string; tbl_name: string; sql: string }[]).map((i) => {
    if (d1TableName(source, i.tbl_name) !== i.tbl_name) fail(drift(`index ${i.name} is on ${i.tbl_name}, which is renamed in D1`));
    return oneLine(i.sql);
  });

const metaOf = (db: DatabaseSync, schema: string): Record<string, string> =>
  Object.fromEntries((db.prepare(`SELECT key, value FROM ${schema}.meta`).all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));

/**
 * Writes the export of the two files into `options.out`. Rows are read one at a
 * time and written as they come, so memory holds a statement, never a table.
 */
export const exportD1 = async (options: ExportOptions): Promise<D1Pointer> => {
  const { out, progress = () => undefined, now = () => new Date() } = options;
  const maxStatement = options.maxStatementBytes ?? DEFAULT_STATEMENT_BYTES;
  await mkdir(out, { recursive: true });
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA query_only = 0");
  db.prepare("ATTACH DATABASE ? AS o").run(options.onrc);
  db.prepare("ATTACH DATABASE ? AS mf").run(options.mf);
  db.exec("PRAGMA query_only = 1");
  const schemaOf: Record<Source, string> = { onrc: "o", mf: "mf" };
  const sources: Source[] = ["onrc", "mf"];
  try {
    const tables = sources.flatMap((s) => tablesOf(db, s, schemaOf[s]));
    const indexes = sources.flatMap((s) => indexesOf(db, s, schemaOf[s]));
    const indexNames = indexes.map((i) => /^CREATE (?:UNIQUE )?INDEX (\S+) /.exec(i)![1]!);
    const names = new Set<string>();
    for (const t of tables) {
      if (names.has(t.d1)) fail(drift(`two tables are called ${t.d1} in D1`));
      names.add(t.d1);
    }
    const meta = { onrc: metaOf(db, "o"), mf: metaOf(db, "mf") } as const;
    const files = makeSqlFiles(out, { maxBytes: options.maxFileBytes ?? DEFAULT_FILE_BYTES });
    const counts: Record<string, number> = {};
    const ftsRows: Record<string, number> = {};

    for (const t of tables) await files.statement("schema", t.ddl);
    const countOf = (d1: string, n: number): void => {
      if (!tables.find((t) => t.d1 === d1)?.virtual) counts[d1] = n;
    };

    /** Streams `SELECT <columns> FROM <from>` as INSERT INTO <into> statements, each under the size limit; returns the rows written. */
    const insert = async (into: string, columns: readonly string[], select: string, stage: string, part: "data" | "indexes"): Promise<number> => {
      const head = `INSERT INTO ${into} (${columns.map(quoted).join(", ")}) VALUES `;
      let rows = 0;
      let values: string[] = [];
      let size = head.length;
      const flush = async (): Promise<void> => {
        if (values.length === 0) return;
        await files.statement(part, head + values.join(","));
        values = [];
        size = head.length;
      };
      for (const row of db.prepare(select).iterate()) {
        const tuple = `(${Object.values(row).map(literal).join(",")})`;
        const bytes = Buffer.byteLength(tuple) + 1;
        if (head.length + bytes > maxStatement) fail(drift(`one row of ${into} is ${bytes} bytes, over the ${maxStatement} a statement may hold`));
        if (size + bytes > maxStatement) await flush();
        values.push(tuple);
        size += bytes;
        rows++;
        if (rows % 100_000 === 0) progress(stage, rows);
      }
      await flush();
      progress(stage, rows);
      return rows;
    };

    for (const t of tables) {
      if (t.name === "meta") continue;
      const schema = schemaOf[t.source];
      const fts = t.virtual ? FTS_OF[t.name] : undefined;
      if (t.virtual && fts === undefined) fail(drift(`${t.name} is a full-text table this export does not know the text of`));
      const rows =
        fts !== undefined
          ? await insert(t.d1, ["rowid", "name"], `SELECT id AS rowid, ${quoted(fts.column)} AS name FROM ${schema}.${fts.of} ORDER BY id`, t.d1, "data")
          : await insert(t.d1, t.columns, `SELECT ${t.columns.map(quoted).join(", ")} FROM ${schema}.${quoted(t.name)}`, t.d1, "data");
      countOf(t.d1, rows);
      ftsRows[t.d1] = rows;
    }

    // The full-text rows are built from the table they index: prove that is what the build did, on a sample.
    const probes: FtsProbe[] = [];
    // (the full-text tables' own row counts are checked against the tables they index, here, not by the job)
    for (const t of tables.filter((x) => x.virtual)) {
      const fts = FTS_OF[t.name]!;
      if (ftsRows[t.d1] !== counts[d1TableName(t.source, fts.of)]) fail(drift(`${t.d1} has ${ftsRows[t.d1]} rows, ${fts.of} has ${counts[d1TableName(t.source, fts.of)]}`));
    }
    for (const t of tables.filter((x) => x.virtual)) {
      const fts = FTS_OF[t.name]!;
      const schema = schemaOf[t.source];
      const total = counts[fts.of] ?? counts[d1TableName(t.source, fts.of)] ?? 0;
      const sample = db.prepare(`SELECT id, ${quoted(fts.column)} AS name FROM ${schema}.${fts.of} WHERE id % ? = 0`).all(Math.max(1, Math.floor(total / 500))) as { id: number; name: string }[];
      const check = db.prepare(`SELECT 1 AS hit FROM ${schema}.${t.name} WHERE ${t.name} MATCH ? AND rowid = ?`);
      for (const s of sample) {
        const match = ftsQuery(s.name);
        if (match !== undefined && check.get(match, s.id) === undefined) fail(drift(`the full-text table ${t.name} has no row ${s.id} for "${s.name}": it was not built from ${fts.of}.${fts.column}`));
      }
      // A word from the middle row of the table: not in every row, so the count says something.
      const middle = db.prepare(`SELECT ${quoted(fts.column)} AS name FROM ${schema}.${fts.of} ORDER BY id LIMIT 1 OFFSET ?`).get(Math.floor(total / 2)) as { name: string } | undefined;
      const word = middle !== undefined ? [...wordsOf(middle.name)].sort((a, b) => b.length - a.length)[0] : undefined;
      if (word !== undefined) {
        const count = (db.prepare(`SELECT count(*) AS n FROM ${schema}.${t.name} WHERE ${t.name} MATCH ?`).get(`"${word}"`) as { n: number }).n;
        probes.push({ table: t.d1, match: `"${word}"`, count });
      }
    }

    for (const statement of indexes) await files.statement("indexes", statement);
    await files.statement("indexes", "ANALYZE");
    for (const t of tables.filter((x) => x.virtual)) await files.statement("indexes", `INSERT INTO ${t.d1} (${t.d1}) VALUES ('optimize')`);
    for (const t of tables.filter((x) => x.name === "meta")) {
      countOf(t.d1, await insert(t.d1, t.columns, `SELECT ${t.columns.map(quoted).join(", ")} FROM ${schemaOf[t.source]}.meta`, t.d1, "indexes"));
    }
    const written = await files.finish();

    // Indexes, then the full-text tables (dropping one drops its shadow tables), then the rest.
    const reset =
      [...indexNames.map((n) => `DROP INDEX IF EXISTS ${n}`), ...tables.toSorted((a, b) => Number(b.virtual) - Number(a.virtual)).map((t) => `DROP TABLE IF EXISTS ${t.d1}`)].join(";\n") + ";\n";
    await writeFile(join(out, "reset.sql"), reset);

    const pointer: D1Pointer = { format: POINTER_FORMAT, built_at: now().toISOString(), source: meta, counts, probes, files: written };
    await writeFile(join(out, "pointer.json"), `${JSON.stringify(pointer, null, 2)}\n`);
    return pointer;
  } finally {
    db.close();
  }
};

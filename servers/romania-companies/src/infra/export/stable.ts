import { copyFile, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

import { drift, fail } from "../../domain/errors.js";

/**
 * The build numbers companies and people in the order the register's files
 * list them, so the same company can have another id next month. A database
 * that is updated in place (only what changed is written) needs ids that stay:
 * this copies a build into a file where each row keeps the id it had in the
 * previous files, and a row seen for the first time gets an id above every id
 * those files ever used, so an id is never given to something else.
 *
 * A row is the same row when its key is: a company by its register key, a
 * person or a branch by everything it holds (they have nothing else to go by,
 * and a changed person is a removed one and a new one). Rows with equal keys
 * are paired in id order. The tables that point to a company by id (the
 * activities) follow, and the full-text tables are rebuilt on the new ids.
 * Every other table is copied as built, and the statements file is copied whole:
 * its keys are its own (fiscal code, year, kind).
 */

type Stable = {
  /** The columns that say which row is which; `*` is every column but the id. */
  readonly key: readonly string[] | "*";
};

/** The register's tables whose ids are the build's own numbering. */
const STABLE: Readonly<Record<string, Stable>> = {
  firms: { key: ["reg_key"] },
  people: { key: "*" },
  branches: { key: "*" },
};

/** Columns that hold a company's id. */
const REFS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  caen_firm: { firm: "firms" },
};

/** Each full-text table, and the column of the table it indexes. */
export const FTS_OF: Readonly<Record<string, { readonly of: string; readonly column: string }>> = {
  firm_names: { of: "firms", column: "name" },
  people_names: { of: "people", column: "name" },
};

export type Files = { readonly onrc: string; readonly mf: string };

const quoted = (id: string): string => `"${id.replaceAll('"', '""')}"`;

type Master = { readonly type: string; readonly name: string; readonly tbl_name: string; readonly sql: string | null };

/** The column that is a rowid table's id: its INTEGER PRIMARY KEY, else `rowid`. */
export const idColumnOf = (db: DatabaseSync, schema: string, table: string): string => {
  const pk = (db.prepare(`SELECT name, type FROM pragma_table_info(?, ?) WHERE pk > 0`).all(table, schema) as { name: string; type: string }[]);
  return pk.length === 1 && pk[0]!.type.toUpperCase() === "INTEGER" ? pk[0]!.name : "rowid";
};

const columnsOf = (db: DatabaseSync, schema: string, table: string): string[] =>
  (db.prepare(`SELECT name FROM pragma_table_info(?, ?)`).all(table, schema) as { name: string }[]).map((c) => c.name);

/**
 * Writes `out.onrc` and `out.mf` from the build in `built`, with the ids of
 * `previous` (newest first: when two disagree, the first wins). With no
 * previous files the ids are the build's own order, from 1.
 */
export const stabilize = async (built: Files, previous: readonly Files[], out: Files, progress: (stage: string) => void = () => undefined): Promise<void> => {
  await rm(out.onrc, { force: true });
  await copyFile(built.mf, out.mf);
  const db = new DatabaseSync(out.onrc, { open: true, defensive: false } as ConstructorParameters<typeof DatabaseSync>[1]);
  try {
    db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -400000; PRAGMA temp_store = FILE;");
    db.prepare("ATTACH DATABASE ? AS b").run(built.onrc);
    previous.forEach((p, i) => db.prepare(`ATTACH DATABASE ? AS p${i}`).run(p.onrc));
    const prevs = previous.map((_, i) => `p${i}`);

    const master = db.prepare("SELECT type, name, tbl_name, sql FROM b.sqlite_master ORDER BY rowid").all() as Master[];
    const virtual = master.filter((m) => m.type === "table" && /^CREATE VIRTUAL TABLE/i.test(m.sql ?? "")).map((m) => m.name);
    const shadow = (name: string): boolean => virtual.some((v) => name.startsWith(`${v}_`));
    const tables = master.filter((m) => m.type === "table" && m.sql !== null && !m.name.startsWith("sqlite_") && !shadow(m.name));
    for (const name of virtual) if (FTS_OF[name] === undefined) fail(drift(`${name} is a full-text table this step does not know the text of`));
    for (const t of tables) db.exec(t.sql!);

    // One map per stable table: the build's id (`old`) and the id it keeps (`id`).
    for (const [table, spec] of Object.entries(STABLE)) {
      if (!tables.some((t) => t.name === table)) continue;
      progress(`ids of ${table}`);
      const idCol = idColumnOf(db, "b", table);
      const keyCols = spec.key === "*" ? columnsOf(db, "b", table).filter((c) => c !== idCol) : spec.key;
      const key = `json_array(${keyCols.map(quoted).join(", ")})`;
      db.exec(`CREATE TEMP TABLE pm_${table} (key TEXT NOT NULL, k INTEGER NOT NULL, id INTEGER NOT NULL, PRIMARY KEY (key, k)) WITHOUT ROWID`);
      for (const p of prevs) {
        if (db.prepare(`SELECT 1 AS x FROM ${p}.sqlite_master WHERE type = 'table' AND name = ?`).get(table) === undefined) continue;
        db.exec(`INSERT OR IGNORE INTO pm_${table} (key, k, id)
          SELECT key, row_number() OVER (PARTITION BY key ORDER BY id), id FROM (SELECT ${key} AS key, ${idCol} AS id FROM ${p}.${quoted(table)})`);
      }
      const base = (db.prepare(`SELECT coalesce(max(id), 0) AS n FROM pm_${table}`).get() as { n: number }).n;
      db.exec(`CREATE TEMP TABLE m_${table} (old INTEGER PRIMARY KEY, id INTEGER);
        INSERT INTO m_${table} (old, id)
          SELECT n.old, pm.id FROM (SELECT ${idCol} AS old, ${key} AS key, row_number() OVER (PARTITION BY ${key} ORDER BY ${idCol}) AS k FROM b.${quoted(table)}) n
          LEFT JOIN pm_${table} pm ON pm.key = n.key AND pm.k = n.k;
        CREATE INDEX temp.m_${table}_kept ON m_${table} (id);
        UPDATE m_${table} SET id = NULL WHERE id IS NOT NULL AND old > (SELECT min(x.old) FROM m_${table} x WHERE x.id = m_${table}.id);
        WITH fresh AS (SELECT old, row_number() OVER (ORDER BY old) AS r FROM m_${table} WHERE id IS NULL)
          UPDATE m_${table} SET id = ${base} + fresh.r FROM fresh WHERE m_${table}.old = fresh.old;
        CREATE UNIQUE INDEX temp.m_${table}_id ON m_${table} (id);
        DROP TABLE pm_${table};`);
    }

    for (const t of tables) {
      if (virtual.includes(t.name)) continue;
      progress(t.name);
      const cols = columnsOf(db, "b", t.name);
      const stable = STABLE[t.name];
      const refs = REFS[t.name] ?? {};
      if (stable !== undefined) {
        const idCol = idColumnOf(db, "b", t.name);
        const rest = cols.filter((c) => c !== idCol);
        const target = idCol === "rowid" ? ["rowid", ...rest] : cols;
        const values = (idCol === "rowid" ? ["m.id", ...rest.map((c) => `s.${quoted(c)}`)] : cols.map((c) => (c === idCol ? "m.id" : `s.${quoted(c)}`)));
        db.exec(`INSERT INTO main.${quoted(t.name)} (${target.map((c) => (c === "rowid" ? c : quoted(c))).join(", ")})
          SELECT ${values.join(", ")} FROM b.${quoted(t.name)} s JOIN m_${t.name} m ON m.old = s.${idCol} ORDER BY m.id`);
      } else if (Object.keys(refs).length > 0) {
        const joins = Object.entries(refs).map(([col, of], i) => `JOIN m_${of} r${i} ON r${i}.old = s.${quoted(col)}`);
        const values = cols.map((c) => (refs[c] !== undefined ? `r${Object.keys(refs).indexOf(c)}.id` : `s.${quoted(c)}`));
        db.exec(`INSERT INTO main.${quoted(t.name)} (${cols.map(quoted).join(", ")}) SELECT ${values.join(", ")} FROM b.${quoted(t.name)} s ${joins.join(" ")} ORDER BY ${values.join(", ")}`);
      } else {
        db.exec(`INSERT INTO main.${quoted(t.name)} (${cols.map(quoted).join(", ")}) SELECT ${cols.map(quoted).join(", ")} FROM b.${quoted(t.name)}`);
      }
      const [inBuilt, inOut] = [`b.${quoted(t.name)}`, `main.${quoted(t.name)}`].map((x) => (db.prepare(`SELECT count(*) AS n FROM ${x}`).get() as { n: number }).n);
      if (inBuilt !== inOut) fail(drift(`${t.name} has ${inBuilt} rows in the build and ${inOut} with stable ids`));
    }

    for (const name of virtual) {
      progress(name);
      const fts = FTS_OF[name]!;
      db.exec(`INSERT INTO main.${name} (rowid, ${quoted(fts.column)}) SELECT ${idColumnOf(db, "main", fts.of)}, ${quoted(fts.column)} FROM main.${quoted(fts.of)} ORDER BY 1;
        INSERT INTO main.${name} (${name}) VALUES ('optimize')`);
    }
    progress("indexes");
    for (const i of master.filter((m) => m.type === "index" && m.sql !== null)) db.exec(i.sql!);
    db.exec("ANALYZE");
  } finally {
    db.close();
  }
};

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

import { drift, fail } from "../../domain/errors.js";
import { type D1Pointer, ftsTriggers, literal, POINTER_FORMAT, probesOf, quoted, type Table, tablesOf } from "./d1.js";
import { makeSqlFiles } from "./sqlfiles.js";
import type { Files } from "./stable.js";

/**
 * What a D1 database that holds an earlier build needs to hold `next`, as SQL
 * that writes only the rows that differ: D1 bills every row written, and a
 * month of the register changes a small part of it.
 *
 * `previous` are the builds the database may hold (stable ids, see stable.ts):
 * the one last published and, when an update failed halfway, the one it was
 * writing. Every statement brings a row to its value in `next` whichever of
 * them the database holds, so a run that stopped halfway is finished by the
 * next one:
 * - a row no previous build lacks is updated in the columns that differ from
 *   any of them, never in the rest (an unchanged indexed column costs nothing);
 * - a row some previous build lacks is inserted, or updated whole if it is there;
 * - a row of a previous build that `next` lacks is deleted.
 *
 * The full-text tables are not written here: triggers on the tables they index
 * keep them (see `ftsTriggers`), created first if the database lacks them.
 * Tables are written in the order they were created, each as deletes, updates,
 * inserts; the two meta tables last, so a database whose update stopped
 * halfway still names the older build. No BEGIN or COMMIT: D1's import
 * refuses them.
 */

export type DiffOptions = {
  readonly next: Files;
  /** The builds the database may hold now, the published one first. */
  readonly previous: readonly Files[];
  readonly out: string;
  readonly maxFileBytes?: number;
  readonly maxStatementBytes?: number;
  readonly progress?: (stage: string, rows: number) => void;
  readonly now?: () => Date;
};

export type DiffPointer = D1Pointer & {
  readonly mode: "diff";
  /** What the diff applies to: each previous build's fingerprints. */
  readonly base: readonly Readonly<Record<string, string | undefined>>[];
  /** Rows each table gets, by what is done to them. */
  readonly changes: Readonly<Record<string, { readonly deleted: number; readonly updated: number; readonly inserted: number }>>;
};

const DEFAULT_STATEMENT_BYTES = 90_000;
const DEFAULT_FILE_BYTES = 2 * 1024 ** 3;

type Key = { readonly columns: readonly string[]; readonly rowid: boolean };

/** How a row of a table is found: its primary key, or its rowid when it has none. */
const keyOf = (db: DatabaseSync, schema: string, table: string): Key => {
  const pk = (db.prepare(`SELECT name, type, pk FROM pragma_table_info(?, ?) WHERE pk > 0 ORDER BY pk`).all(table, schema) as { name: string }[]).map((c) => c.name);
  return pk.length > 0 ? { columns: pk, rowid: false } : { columns: ["rowid"], rowid: true };
};

const col = (c: string): string => (c === "rowid" ? c : quoted(c));

export const diffD1 = async (options: DiffOptions): Promise<DiffPointer> => {
  const { out, progress = () => undefined, now = () => new Date() } = options;
  if (options.previous.length === 0) fail(drift("a diff needs the build the database holds"));
  const maxStatement = options.maxStatementBytes ?? DEFAULT_STATEMENT_BYTES;
  await mkdir(out, { recursive: true });
  const db = new DatabaseSync(":memory:");
  db.prepare("ATTACH DATABASE ? AS o").run(options.next.onrc);
  db.prepare("ATTACH DATABASE ? AS mf").run(options.next.mf);
  const prevSchemas = options.previous.map((p, i) => {
    db.prepare(`ATTACH DATABASE ? AS po${i}`).run(p.onrc);
    db.prepare(`ATTACH DATABASE ? AS pm${i}`).run(p.mf);
    return { onrc: `po${i}`, mf: `pm${i}` } as const;
  });
  db.exec("PRAGMA query_only = 1");
  const schemaOf = { onrc: "o", mf: "mf" } as const;
  try {
    const tables = (["onrc", "mf"] as const).flatMap((s) => tablesOf(db, s, schemaOf[s]));
    const files = makeSqlFiles(out, { maxBytes: options.maxFileBytes ?? DEFAULT_FILE_BYTES });
    const counts: Record<string, number> = {};
    const changes: Record<string, { deleted: number; updated: number; inserted: number }> = {};

    for (const t of ftsTriggers(tables)) await files.statement("diff", t);

    /** Writes `head + tuples.join(",") + tail` statements, each under the limit. */
    const batched = async (head: string, tail: string, tuples: Iterable<string>, table: string): Promise<void> => {
      let values: string[] = [];
      let size = head.length + tail.length;
      for (const tuple of tuples) {
        const bytes = Buffer.byteLength(tuple) + 1;
        if (head.length + tail.length + bytes > maxStatement) fail(drift(`one row of ${table} is ${bytes} bytes, over the ${maxStatement} a statement may hold`));
        if (size + bytes > maxStatement) {
          await files.statement("diff", head + values.join(",") + tail);
          values = [];
          size = head.length + tail.length;
        }
        values.push(tuple);
        size += bytes;
      }
      if (values.length > 0) await files.statement("diff", head + values.join(",") + tail);
    };
    const tuple = (vs: readonly SQLOutputValue[]): string => `(${vs.map(literal).join(",")})`;

    const ordered = [...tables.filter((t) => t.name !== "meta"), ...tables.filter((t) => t.name === "meta")];
    for (const t of ordered.filter((x) => !x.virtual)) {
      progress(t.d1, 0);
      const schema = schemaOf[t.source];
      const key = keyOf(db, schema, t.name);
      const values = t.columns.filter((c) => !key.columns.includes(c));
      const all = [...(key.rowid ? ["rowid"] : []), ...t.columns];
      const prevs = prevSchemas.map((p) => p[t.source]).filter((p) => db.prepare(`SELECT 1 AS x FROM ${p}.sqlite_master WHERE type = 'table' AND name = ?`).get(t.name) !== undefined);
      const on = (alias: string): string => key.columns.map((k) => `${alias}.${col(k)} = n.${col(k)}`).join(" AND ");
      const from = `${schema}.${quoted(t.name)}`;
      counts[t.d1] = (db.prepare(`SELECT count(*) AS n FROM ${from}`).get() as { n: number }).n;

      // Deletes: a key some previous build holds and next does not.
      const gone = new Map<string, SQLOutputValue[]>();
      for (const p of prevs) {
        const sql = `SELECT ${key.columns.map((k) => `x.${col(k)}`).join(", ")} FROM ${p}.${quoted(t.name)} x WHERE NOT EXISTS (SELECT 1 FROM ${from} n WHERE ${key.columns.map((k) => `n.${col(k)} = x.${col(k)}`).join(" AND ")})`;
        for (const row of db.prepare(sql).iterate()) {
          const ks = Object.values(row);
          gone.set(JSON.stringify(ks), ks);
        }
      }
      const where = key.columns.length === 1 ? `${col(key.columns[0]!)} IN (` : `(${key.columns.map(col).join(", ")}) IN (VALUES `;
      await batched(`DELETE FROM ${t.d1} WHERE ${where}`, ")", [...gone.values()].map((ks) => (key.columns.length === 1 ? literal(ks[0]!) : tuple(ks))), t.d1);

      // Every row of next that differs from a previous build, or that one lacks.
      const select = [
        ...all.map((c, i) => `n.${col(c)} AS c${i}`),
        ...prevs.map((_, j) => `a${j}.${col(key.columns[0]!)} IS NULL AS missing${j}`),
        ...prevs.flatMap((_, j) => values.map((c, i) => `n.${quoted(c)} IS NOT a${j}.${quoted(c)} AS d${j}_${i}`)),
      ];
      const differs = prevs.flatMap((_, j) => [`a${j}.${col(key.columns[0]!)} IS NULL`, ...values.map((c) => `n.${quoted(c)} IS NOT a${j}.${quoted(c)}`)]);
      const sql = `SELECT ${select.join(", ")} FROM ${from} n ${prevs.map((p, j) => `LEFT JOIN ${p}.${quoted(t.name)} a${j} ON ${on(`a${j}`)}`).join(" ")}${differs.length > 0 ? ` WHERE ${differs.join(" OR ")}` : ""}`;
      const inserts: string[] = [];
      const updates = new Map<string, string[]>();
      let updated = 0;
      for (const row of db.prepare(sql).iterate()) {
        const r = row as Record<string, SQLOutputValue>;
        const vs = all.map((_, i) => r[`c${i}`]!);
        if (prevs.length === 0 || prevs.some((_, j) => r[`missing${j}`] === 1)) {
          inserts.push(tuple(vs));
          continue;
        }
        const changed = values.filter((_, i) => prevs.some((_, j) => r[`d${j}_${i}`] === 1));
        const ks = key.columns.map((k) => vs[all.indexOf(k)]!);
        const group = changed.join("\u0000");
        const list = updates.get(group) ?? [];
        list.push(tuple([...ks, ...changed.map((c) => vs[all.indexOf(c)]!)]));
        updates.set(group, list);
        updated++;
      }
      for (const [group, list] of updates) {
        const changed = group.split("\u0000");
        const set = changed.map((c, i) => `${quoted(c)} = v.column${key.columns.length + i + 1}`).join(", ");
        const match = key.columns.map((k, i) => `${t.d1}.${col(k)} = v.column${i + 1}`).join(" AND ");
        await batched(`UPDATE ${t.d1} SET ${set} FROM (VALUES `, `) AS v WHERE ${match}`, list, t.d1);
      }
      const target = `${t.d1} (${all.map(col).join(", ")})`;
      if (key.rowid) await batched(`INSERT OR REPLACE INTO ${target} VALUES `, "", inserts, t.d1);
      else if (values.length === 0) await batched(`INSERT OR IGNORE INTO ${target} VALUES `, "", inserts, t.d1);
      else await batched(`INSERT INTO ${target} VALUES `, ` ON CONFLICT (${key.columns.map(col).join(", ")}) DO UPDATE SET ${values.map((c) => `${quoted(c)} = excluded.${quoted(c)}`).join(", ")}`, inserts, t.d1);
      changes[t.d1] = { deleted: gone.size, updated, inserted: inserts.length };
      progress(t.d1, gone.size + updated + inserts.length);
    }
    const written = await files.finish();

    const meta = Object.fromEntries((["onrc", "mf"] as const).map((s) => [s, Object.fromEntries((db.prepare(`SELECT key, value FROM ${schemaOf[s]}.meta`).all() as { key: string; value: string }[]).map((r) => [r.key, r.value]))])) as D1Pointer["source"];
    const base = prevSchemas.map((p) => {
      const fp = (schema: string): string | undefined => (db.prepare(`SELECT value FROM ${schema}.meta WHERE key = 'fingerprint'`).get() as { value: string } | undefined)?.value;
      return { onrc: fp(p.onrc), mf: fp(p.mf) };
    });
    const pointer: DiffPointer = { format: POINTER_FORMAT, mode: "diff", built_at: now().toISOString(), source: meta, counts, probes: probesOf(db, tables, schemaOf, counts), files: written, base, changes };
    await writeFile(join(out, "pointer.json"), `${JSON.stringify(pointer, null, 2)}\n`);
    return pointer;
  } finally {
    db.close();
  }
};

export type { Table };

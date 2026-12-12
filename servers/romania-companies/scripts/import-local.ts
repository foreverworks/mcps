/**
 * Applies a build-data export (a full one, or a diff onto the database a
 * previous run persisted) to a local D1 database (Miniflare's, which is
 * workerd's own SQLite) the way the import does, file by file and statement by
 * statement, and reports what each file wrote: the rows D1 would bill, from
 * each statement's own `rows_written`, the time it took, and then the count of
 * every table against pointer.json.
 *
 *   npx tsx servers/romania-companies/scripts/import-local.ts <export dir> [--persist <dir>]
 *
 * With --persist the database is kept on disk there (a full export is about
 * 4 GB); without it, it lives in memory. Exits 1 when a count differs.
 */
import { createReadStream, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

import { convertV4MiniflareOptions, Miniflare } from "miniflare";

import type { D1Pointer } from "../src/infra/export/d1.js";

const main = async (): Promise<void> => {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { persist: { type: "string" } } });
  const dir = resolve(positionals[0] ?? "");
  const pointer = JSON.parse(readFileSync(join(dir, "pointer.json"), "utf8")) as D1Pointer;
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "companies" },
      ...(values.persist !== undefined ? { resourcePersistencePath: resolve(values.persist) } : {}),
    }),
  );
  const db = await mf.getD1Database("DB");
  let total = 0;
  const byTarget = new Map<string, number>();
  /** What a statement writes to: a table for an insert, an index for a CREATE INDEX, the full-text table for its optimize. */
  const targetOf = (sql: string): string => {
    const head = sql.slice(0, 200);
    if (head.endsWith("VALUES ('optimize')")) return `optimize ${/^INSERT INTO (\S+)/.exec(head)?.[1] ?? ""}`;
    const insert = /^INSERT (?:OR \w+ )?INTO (\S+)/.exec(head)?.[1];
    if (insert !== undefined) return `rows of ${insert}`;
    const change = /^(UPDATE|DELETE FROM) (\S+)/.exec(head);
    if (change !== null) return `${change[1] === "UPDATE" ? "updates" : "deletes"} of ${change[2]}`;
    const index = /^CREATE (?:UNIQUE )?INDEX (\S+)/.exec(head)?.[1];
    return index !== undefined ? `index ${index}` : (/^\w+/.exec(head)?.[0] ?? "other");
  };
  try {
    // A diff (pointer.mode "diff") goes onto the database as it is: run it with the --persist of the load it follows.
    for (const file of [...(pointer.mode === "diff" ? [] : ["reset.sql"]), ...pointer.files.map((f) => f.name)]) {
      const started = Date.now();
      let written = 0;
      let statements = 0;
      for await (const line of createInterface({ input: createReadStream(join(dir, file)), crlfDelay: Infinity })) {
        if (line.trim() === "") continue;
        const result = await db.prepare(line).run();
        written += result.meta.rows_written ?? 0;
        const target = targetOf(line);
        byTarget.set(target, (byTarget.get(target) ?? 0) + (result.meta.rows_written ?? 0));
        statements++;
      }
      total += written;
      console.log(`${file}: ${statements} statements, ${written} rows written, ${Math.round((Date.now() - started) / 1000)} s`);
    }
    for (const [target, n] of [...byTarget].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(12)}  ${target}`);
    console.log(`total rows written: ${total}`);
    let wrong = 0;
    for (const [table, n] of Object.entries(pointer.counts)) {
      const got = (await db.prepare(`SELECT count(*) AS n FROM "${table}"`).first<{ n: number }>())?.n;
      if (got !== n) {
        wrong++;
        console.log(`COUNT ${table}: ${got} but ${n} expected`);
      }
    }
    for (const p of pointer.probes) {
      const got = (await db.prepare(`SELECT count(*) AS n FROM ${p.table} WHERE ${p.table} MATCH ?`).bind(p.match).first<{ n: number }>())?.n;
      if (got !== p.count) {
        wrong++;
        console.log(`PROBE ${p.table} ${p.match}: ${got} but ${p.count} expected`);
      }
    }
    console.log(wrong === 0 ? "counts and probes match" : `${wrong} mismatches`);
    process.exitCode = wrong === 0 ? 0 : 1;
  } finally {
    await mf.dispose();
  }
};

main().catch((thrown: unknown) => {
  console.error(thrown instanceof Error ? thrown.message : String(thrown));
  process.exit(1);
});

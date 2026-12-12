/**
 * Builds the register and the statements with the server's own code and writes
 * them as SQL a Cloudflare D1 database can import.
 *
 *   npx tsx servers/romania-companies/scripts/build-data.ts --out <dir> [--current <pointer.json>] [--previous <dir>]... [--state <dir>] [--max-file-mb <n>]
 *
 * Writes into `<dir>`: reset.sql, schema.sql, data-0001.sql ..., indexes.sql
 * and pointer.json (format, built_at, source, counts, probes, files); see
 * src/infra/export/d1.ts for what each holds. The downloads (about 3 GB) and
 * the two SQLite files (about 4 GB) are built in `--state` (default
 * `<dir>/../<name>-state`), which a later run reuses; delete it when done.
 *
 * `<dir>/state` holds onrc.sqlite and mf.sqlite as the database will hold
 * them (stable ids): keep it, and give it as `--previous` to the next run,
 * which then writes diff-0001.sql ... instead (only the rows that changed, no
 * reset.sql). Give a second `--previous` when the database may hold either of
 * two builds (an update stopped halfway): the diff brings it to the new one
 * from both.
 *
 * With `--current` (the live pointer.json), the data.gov.ro catalogue is read
 * first; when both fingerprints equal the ones in the pointer's `source`, the
 * script prints "unchanged: ..." and exits 0 without downloading or writing
 * anything. Any failure exits non-zero. Needs Node 22.19 or newer.
 */
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { inChild } from "../src/infra/build/child.js";
import { makeCatalogue } from "../src/infra/catalogue.js";
import { buildExport } from "../src/infra/export/build.js";
import { makeDownload } from "../src/infra/files.js";

const main = async (): Promise<void> => {
  const { values } = parseArgs({ options: { out: { type: "string" }, current: { type: "string" }, state: { type: "string" }, "max-file-mb": { type: "string" }, previous: { type: "string", multiple: true } } });
  if (values.out === undefined) throw new Error("--out <dir> is required");
  const out = resolve(values.out);
  const stateDir = resolve(values.state ?? join(dirname(out), `${basename(out)}-state`));
  const current = values.current !== undefined ? (JSON.parse(await readFile(values.current, "utf8")) as { source?: Record<string, Record<string, string> | undefined> }) : undefined;
  const started = Date.now();
  let last = "";
  const result = await buildExport({
    out,
    stateDir,
    ...(current !== undefined ? { current } : {}),
    catalogue: makeCatalogue(),
    download: makeDownload(),
    runBuild: inChild,
    previous: (values.previous ?? []).map((dir) => ({ onrc: join(resolve(dir), "onrc.sqlite"), mf: join(resolve(dir), "mf.sqlite") })),
    ...(values["max-file-mb"] !== undefined ? { maxFileBytes: Number(values["max-file-mb"]) * 1024 ** 2 } : {}),
    progress: (stage, rows) => {
      if (stage !== last) console.error(`${new Date().toISOString()} ${stage}`);
      last = stage;
      void rows;
    },
  });
  if (!result.changed) {
    console.log(`unchanged: register ${result.fingerprints.onrc}, statements ${result.fingerprints.mf}`);
    return;
  }
  const { pointer } = result;
  const bytes = pointer.files.reduce((n, f) => n + f.bytes, 0);
  const rows = Object.values(pointer.counts).reduce((n, c) => n + c, 0);
  if (pointer.mode === "diff" && "changes" in pointer) {
    const c = Object.values(pointer.changes as Record<string, { deleted: number; updated: number; inserted: number }>);
    console.log(`diff: ${c.reduce((n, x) => n + x.deleted, 0)} deleted, ${c.reduce((n, x) => n + x.updated, 0)} updated, ${c.reduce((n, x) => n + x.inserted, 0)} inserted`);
  }
  console.log(`built (${pointer.mode}): ${pointer.files.length} files, ${(bytes / 1024 ** 3).toFixed(2)} GiB of SQL, ${rows} rows in ${Object.keys(pointer.counts).length} tables, ${Math.round((Date.now() - started) / 1000)} s, in ${out}`);
};

main().catch((thrown: unknown) => {
  console.error(thrown instanceof Error ? thrown.message : String(thrown));
  process.exit(1);
});

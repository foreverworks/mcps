/**
 * Builds the timetable snapshot a Cloudflare Worker serves: reads data.gov.ro
 * with this server's own adapter (the live catalogue, every timetable file in
 * force or coming), encodes it (src/infra/snapshot.ts) and writes, with the
 * kit's writeDataObject,
 *
 *   <out>/romania-trains.json.gz   the gzipped snapshot
 *   <out>/pointer.json             the blue/green pointer, without `key`
 *                                  (whoever uploads the object fills it in)
 *
 *   npx tsx servers/romania-trains/scripts/build-data.ts --out <dir> [--current <pointer.json>]
 *
 * With --current, the live pointer (a file the job fetched): the catalogue is
 * read first, and when its files (address and last change) and operators are
 * what that pointer's source lists, nothing is downloaded or written: it
 * prints "unchanged: ..." and exits 0. A missing file is no pointer, and the
 * build goes ahead. Prints one summary line and exits non-zero on failure,
 * a timetable file that could not be read included.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { writeDataObject } from "@foreverworks/mcp-kit";

import { dateIn } from "../src/app/usecases/common.js";
import { makeDataGov, readCatalogue } from "../src/infra/datagov.js";
import { encodeSnapshot, SNAPSHOT_FORMAT } from "../src/infra/snapshot.js";
import { sameSource, sourceOf } from "../src/infra/source.js";
import { TIME_ZONE } from "../src/zone.js";

const SERVER = "romania-trains";

const main = async (): Promise<void> => {
  const { values } = parseArgs({ options: { out: { type: "string" }, current: { type: "string" } } });
  if (values.out === undefined || values.out === "") throw new Error("usage: build-data.ts --out <dir> [--current <pointer.json>]");
  const day = (): string => dateIn(TIME_ZONE, Date.now());
  const catalogue = await readCatalogue(day());
  if (values.current !== undefined) {
    if (existsSync(values.current)) {
      const pointer = JSON.parse(readFileSync(values.current, "utf8")) as { readonly format?: unknown; readonly built_at?: unknown; readonly source?: unknown };
      if (pointer.format === SNAPSHOT_FORMAT && sameSource(pointer.source, catalogue)) {
        console.log(`${SERVER}: unchanged: ${catalogue.wanted.length} timetable files and ${new Set([...catalogue.wanted, ...catalogue.skipped].map((c) => c.operator.id)).size} operators as in the snapshot built ${String(pointer.built_at)}`);
        return;
      }
    } else console.log(`${SERVER}: no pointer at ${values.current}, building`);
  }
  const loaded = await makeDataGov(Date.now, day).loaded();
  // A snapshot missing an operator's file would replace a complete one: the build fails instead, and the live data stays.
  if (loaded.failures.length > 0) throw new Error(`${loaded.failures.length} timetable file(s) failed: ${loaded.failures.map((f) => `${f.resource}: ${f.message}`).join("; ")}`);
  const bytes = encodeSnapshot(loaded);
  const source = sourceOf(catalogue, loaded.checkedAt, loaded.failures);
  const written = writeDataObject({ dir: resolve(values.out), server: SERVER, format: SNAPSHOT_FORMAT, ext: "json", bytes, source });
  console.log(
    `${SERVER}: ${loaded.timetables.length} timetables, ${source.operators.length} operators, ${loaded.network.trains.length} trains, ${loaded.network.stations.size} stations; ` +
      `${written.bytes} bytes, ${written.storedBytes} gzipped, ${written.objectPath}`,
  );
};

main().catch((error: unknown) => {
  console.error(`${SERVER}: build-data failed:`, error);
  process.exit(1);
});

/**
 * Builds the timetable snapshot a Cloudflare Worker serves: reads data.gov.ro
 * with this server's own adapter (the live catalogue, every timetable file in
 * force or coming), encodes it (src/infra/snapshot.ts) and writes
 *
 *   <out>/romania-trains.json.gz   the gzipped snapshot
 *   <out>/pointer.json             the blue/green pointer, without `key`
 *                                  (whoever uploads the object fills it in)
 *
 *   npx tsx servers/romania-trains/scripts/build-data.ts --out <dir>
 *
 * Prints one summary line and exits non-zero on failure. A load that could not
 * read every file (failures) is built and says so: the pointer's source lists
 * them, and the job decides what to do with it.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

import { dateIn } from "../src/app/usecases/common.js";
import { TIME_ZONE } from "../src/composition.js";
import { makeDataGov } from "../src/infra/datagov.js";
import { encodeSnapshot, SNAPSHOT_FORMAT } from "../src/infra/snapshot.js";

const SERVER = "romania-trains";

/**
 * The data-object writer of the kit's worker entry (`writeDataObject`), with
 * its signature, until it lands on this branch: gzips the bytes to
 * `<dir>/<server>.<ext>.gz` and writes `<dir>/pointer.json` without `key`.
 * Switch to the kit's import when it is available.
 */
type WriteDataObject = (input: {
  readonly dir: string;
  readonly server: string;
  readonly format: string;
  readonly ext: string;
  readonly bytes: Uint8Array;
  readonly source: unknown;
}) => Promise<{ readonly object: string; readonly pointer: string; readonly sha256: string; readonly stored: number }>;

const writeDataObject: WriteDataObject = async ({ dir, server, format, ext, bytes, source }) => {
  await mkdir(dir, { recursive: true });
  const stored = gzipSync(bytes, { level: 9 });
  const sha256 = createHash("sha256").update(stored).digest("hex");
  const object = join(dir, `${server}.${ext}.gz`);
  const pointer = join(dir, "pointer.json");
  await writeFile(object, stored);
  await writeFile(pointer, `${JSON.stringify({ format, built_at: new Date().toISOString(), bytes: bytes.length, sha256, source }, null, 2)}\n`);
  return { object, pointer, sha256, stored: stored.length };
};

const main = async (): Promise<void> => {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  if (values.out === undefined || values.out === "") throw new Error("usage: build-data.ts --out <dir>");
  const dir = resolve(values.out);
  const loaded = await makeDataGov(Date.now, () => dateIn(TIME_ZONE, Date.now())).loaded();
  const bytes = encodeSnapshot(loaded);
  const source = {
    catalogue: "https://data.gov.ro/organization/sc-informatica-feroviara-sa",
    checked_at: new Date(loaded.checkedAt).toISOString(),
    operators: [...new Set(loaded.timetables.map((t) => t.operator.id))].sort(),
    timetables: loaded.timetables.map((t) => ({ operator: t.operator.id, name: t.resourceName, url: t.resourceUrl, valid_from: t.validFrom, valid_to: t.validTo, trains: t.trains.length })),
    skipped: loaded.skipped.map((s) => ({ operator: s.operator.id, reason: s.reason })),
    failures: loaded.failures.map((f) => ({ operator: f.operator.id, file: f.resource, message: f.message })),
  };
  const written = await writeDataObject({ dir, server: SERVER, format: SNAPSHOT_FORMAT, ext: "json", bytes, source });
  console.log(
    `${SERVER}: ${source.timetables.length} timetables, ${source.operators.length} operators, ${loaded.network.trains.length} trains, ${loaded.network.stations.size} stations; ` +
      `${bytes.length} bytes, ${written.stored} gzipped, ${written.object}${loaded.failures.length > 0 ? `; ${loaded.failures.length} file(s) failed` : ""}`,
  );
};

main().catch((error: unknown) => {
  console.error(`${SERVER}: build-data failed:`, error);
  process.exit(1);
});

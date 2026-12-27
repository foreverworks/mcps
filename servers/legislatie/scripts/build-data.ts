/**
 * Builds the copy of the acts a Cloudflare Worker serves: reads the public dataset foreverworks/surse-oficiale-ro at
 * the commit its `main` is at (scripts/dataset.ts), packs it (scripts/packActs.ts), reads every consolidation back and
 * compares it (scripts/readBack.ts), and leaves
 *
 *   <out>/legislatie.json.gz   the pack: a gzip member for each part (src/infra/pack.ts), the catalog last
 *   <out>/pointer.json         the blue/green pointer, without `key` (whoever uploads the object fills it in)
 *
 *   npx tsx servers/legislatie/scripts/build-data.ts --out <dir> [--current <pointer.json>] [--allow-fewer] [--from <dir>]
 *
 * With --current, the live pointer (a file the job fetched): when it names the same commit nothing is downloaded or
 * written, it prints "unchanged: ..." and exits 0; and a dataset with fewer acts or fewer consolidations than that
 * pointer says is refused, unless --allow-fewer says it is meant. A missing file is no pointer, and the build goes
 * ahead. --from builds from the three Parquet files in a folder instead of the Hub.
 *
 * Nothing here asks the Portal Legislativ anything. Prints warnings and one summary line, and exits non-zero on
 * failure, with no pack left in <out>.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { writeDataPack } from "@foreverworks/mcp-kit";
import { parsePointer } from "@foreverworks/mcp-kit/worker";

import { PACK_FORMAT } from "../src/infra/pack.js";
import { DATASET, hubFiles, localFiles, readRows } from "./dataset.js";
import { type Current, fewerThan, packActs } from "./packActs.js";
import { readBack } from "./readBack.js";

const SERVER = "legislatie";

const main = async (): Promise<void> => {
  const { values } = parseArgs({ options: { out: { type: "string" }, current: { type: "string" }, from: { type: "string" }, "allow-fewer": { type: "boolean", default: false } } });
  if (values.out === undefined || values.out === "") throw new Error("usage: build-data.ts --out <dir> [--current <pointer.json>] [--allow-fewer] [--from <dir>]");
  let current: Current | undefined;
  if (values.current !== undefined) {
    if (existsSync(values.current)) current = JSON.parse(readFileSync(values.current, "utf8")) as Current;
    else console.log(`${SERVER}: no pointer at ${values.current}, building`);
  }
  const files = values.from === undefined ? await hubFiles() : localFiles(resolve(values.from));
  if (current?.format === PACK_FORMAT && current.source?.revision === files.revision) {
    console.log(`${SERVER}: unchanged: ${DATASET} is at ${files.revision}, as in the copy built ${String(current.built_at)}`);
    return;
  }
  const rows = await readRows(files);
  const counts = { acts: rows.acts.length, consolidations: rows.consolidations.length };
  const fewer = fewerThan(current, counts);
  if (fewer !== undefined && !values["allow-fewer"]) throw new Error(`the dataset at ${files.revision} has ${fewer}: if that is meant, build with --allow-fewer`);
  const { register, parts, warnings } = packActs(rows, files.revision);
  const checkedAt = register.acts.map((act) => act.checkedAt).reduce((a, b) => (a === null || b === null ? null : a < b ? a : b));
  const written = writeDataPack({ dir: resolve(values.out), server: SERVER, format: PACK_FORMAT, ext: "json", parts, source: { dataset: DATASET, revision: files.revision, ...counts, checked_at: checkedAt } });
  try {
    const pointer = parsePointer(JSON.stringify({ ...(JSON.parse(readFileSync(written.pointerPath, "utf8")) as object), key: `${SERVER}/built` }));
    const back = await readBack(pointer, readFileSync(written.objectPath), rows);
    for (const warning of [...warnings, ...back.warnings]) console.log(`${SERVER}: warning: ${warning}`);
    const largest = (pattern: RegExp): string => {
      const [part] = parts.filter(({ name }) => pattern.test(name)).sort((a, b) => b.bytes.length - a.bytes.length);
      return part === undefined ? "none" : `${part.name}, ${part.bytes.length} bytes`;
    };
    console.log(
      `${SERVER}: ${counts.acts} acts, ${back.consolidations} consolidations read back and compared, ${rows.articles.length} texts, revision ${files.revision}; ` +
        `${parts.length} parts (largest in force: ${largest(/\/now$/)}; largest of history: ${largest(/\/h\d+$/)}); ${written.bytes} bytes, ${written.storedBytes} gzipped, ${written.objectPath}`,
    );
  } catch (error: unknown) {
    rmSync(written.objectPath, { force: true });
    rmSync(written.pointerPath, { force: true });
    throw error;
  }
};

main().catch((error: unknown) => {
  console.error(`${SERVER}: build-data failed:`, error);
  process.exit(1);
});

/**
 * Builds the data object the Cloudflare Worker serves from: the published
 * GTFS feed, read and indexed by the server's own code, as one snapshot.
 *
 *   npx tsx scripts/build-data.ts --out <dir> [--current <pointer.json>] [--feed <feed.zip>] [--url <feed url>]
 *
 * Writes `<dir>/bucharest-transit.snapshot.gz` and `<dir>/pointer.json` (no
 * `key`: the job that uploads fills it in) and prints one summary line. With
 * `--current`, the live pointer, it asks the publisher whether the feed
 * changed (a conditional GET on the ETag and Last-Modified the pointer
 * recorded) and, when it did not, prints "unchanged: ..." and writes nothing.
 * With `--feed` the zip is read from a file instead. Parsing the zip takes
 * about 340 MB at its peak, which is why the Worker never does it. Exits
 * non-zero on any failure.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

import { buildData, readText, SERVER } from "./build.js";

/** The live pointer's text; a missing file is no pointer, and the build goes ahead. */
const currentText = (path: string | undefined): string | undefined => {
  if (path === undefined) return undefined;
  if (existsSync(path)) return readText(path);
  console.log(`${SERVER}: no pointer at ${path}, building`);
  return undefined;
};

const main = async (): Promise<void> => {
  const { values } = parseArgs({ options: { out: { type: "string" }, current: { type: "string" }, feed: { type: "string" }, url: { type: "string" } } });
  if (values.out === undefined) throw new Error("usage: npx tsx scripts/build-data.ts --out <dir> [--current <pointer.json>] [--feed <feed.zip>] [--url <feed url>]");
  const result = await buildData({ out: values.out, feedFile: values.feed, url: values.url, current: currentText(values.current) });
  console.log(result.summary);
};

main().catch((thrown: unknown) => {
  console.error(`${SERVER}: build failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
  process.exit(1);
});

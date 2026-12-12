/**
 * Builds the data object the Cloudflare Worker serves from: the published
 * GTFS feed, read and indexed by the server's own code, as one snapshot.
 *
 *   npx tsx scripts/build-data.ts --out <dir> [--feed <feed.zip>] [--url <feed url>]
 *
 * Writes `<dir>/bucharest-transit.snapshot.gz` and `<dir>/pointer.json` (no
 * `key`: the job that uploads fills it in) and prints one summary line. A
 * plain download every time; asking the publisher whether the feed changed is
 * the job's business. With `--feed` the zip is read from a file instead.
 * Parsing the zip takes about 340 MB at its peak, which is why the Worker
 * never does it. Exits non-zero on any failure.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { USER_AGENT, TIME_ZONE } from "../src/composition.js";
import { dateIn } from "../src/app/usecases/common.js";
import { FEED_URL, makeFeedSource } from "../src/infra/feedSource.js";
import { encodeIndex, SNAPSHOT_FORMAT } from "../src/infra/snapshot.js";
import { writeDataObject } from "./dataObject.js";

export const SERVER = "bucharest-transit";

const main = async (): Promise<void> => {
  const { values } = parseArgs({ options: { out: { type: "string" }, feed: { type: "string" }, url: { type: "string" } } });
  if (values.out === undefined) throw new Error("usage: npx tsx scripts/build-data.ts --out <dir> [--feed <feed.zip>] [--url <feed url>]");
  const stateDir = mkdtempSync(join(tmpdir(), "bt-build-"));
  try {
    const feed = makeFeedSource(Date.now, {
      stateDir,
      userAgent: USER_AGENT,
      today: () => dateIn(TIME_ZONE, Date.now()),
      ...(values.url === undefined ? {} : { url: values.url }),
      ...(values.feed === undefined ? {} : { file: values.feed }),
    });
    const loaded = await feed.loaded();
    if (loaded.feed.trips.length === 0 || loaded.network.patterns.length === 0) throw new Error("the feed holds no trips; refusing to build a snapshot from it");
    const bytes = encodeIndex(loaded);
    const written = await writeDataObject({
      dir: values.out,
      server: SERVER,
      format: SNAPSHOT_FORMAT,
      ext: "snapshot",
      bytes,
      source: {
        url: loaded.source.origin === "file" ? "" : (values.url ?? FEED_URL),
        etag: loaded.source.etag ?? null,
        last_modified: loaded.source.lastModified ?? null,
        feed_version: loaded.feed.info.version,
        calendar_start: loaded.feed.info.start,
        calendar_end: loaded.feed.info.end,
        feed_bytes: loaded.source.bytes,
      },
    });
    console.log(
      `${SERVER}: feed ${loaded.feed.info.version} (${loaded.feed.info.start} to ${loaded.feed.info.end}), ${loaded.feed.trips.length} trips, ${written.bytes} bytes, ${written.stored} gzipped, sha256 ${written.sha256.slice(0, 12)}, ${written.dataPath}`,
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
};

main().catch((thrown: unknown) => {
  console.error(`${SERVER}: build failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
  process.exit(1);
});

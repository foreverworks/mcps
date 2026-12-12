/**
 * What the Workers smoke puts in the bucket before it runs the Worker: the
 * invented city of test/fixture.ts, indexed and encoded the way the builder
 * does, and the pointer to it, as the job would write them.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeDataObject } from "@foreverworks/mcp-kit";

import { buildDeps } from "../src/composition.js";
import { encodeIndex, SNAPSHOT_FORMAT } from "../src/infra/snapshot.js";
import { fixtureZip } from "../test/fixture.js";

const SERVER = "bucharest-transit";

export const seed = async (): Promise<{ r2: Record<string, Uint8Array> }> => {
  const dir = mkdtempSync(join(tmpdir(), "bt-seed-"));
  try {
    const file = join(dir, "feed.zip");
    writeFileSync(file, fixtureZip());
    const loaded = await buildDeps({ env: { BUCHAREST_TRANSIT_FEED_FILE: file } }).feed.loaded();
    const key = `${SERVER}/blue.snapshot.gz`;
    const written = writeDataObject({ dir, server: SERVER, format: SNAPSHOT_FORMAT, ext: "snapshot", bytes: encodeIndex(loaded), source: { feed_version: loaded.feed.info.version, calendar_end: loaded.feed.info.end } });
    const pointer = { ...(JSON.parse(readFileSync(written.pointerPath, "utf8")) as object), key };
    return { r2: { [key]: readFileSync(written.objectPath), [`${SERVER}/current.json`]: new TextEncoder().encode(JSON.stringify(pointer)) } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

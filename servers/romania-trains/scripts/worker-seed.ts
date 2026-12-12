/**
 * What the Worker smoke (scripts/workers-smoke.ts) puts in the bucket before
 * it runs romania-trains: the snapshot of the test fixtures' invented
 * timetables (test/fixtures.ts), built as the scheduled job builds it
 * (writeDataObject), in the blue slot, with the pointer that names it.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeDataObject } from "@foreverworks/mcp-kit";

import { buildDeps } from "../src/composition.js";
import { encodeSnapshot, SNAPSHOT_FORMAT } from "../src/infra/snapshot.js";
import { sourceOf } from "../src/infra/source.js";
import { fake, NOW } from "../test/fixtures.js";

export type Seed = { readonly r2: Readonly<Record<string, Uint8Array>> };

/** Writes a snapshot of `loaded` as the job would and reads back the two objects the bucket holds. */
export const seedOf = (bytes: Uint8Array, source: Readonly<Record<string, unknown>>): Seed => {
  const dir = mkdtempSync(join(tmpdir(), "romania-trains-seed-"));
  try {
    const written = writeDataObject({ dir, server: "romania-trains", format: SNAPSHOT_FORMAT, ext: "json", bytes, source });
    const pointer = JSON.parse(readFileSync(written.pointerPath, "utf8")) as Record<string, unknown>;
    const key = "romania-trains/blue.json.gz";
    return { r2: { [key]: readFileSync(written.objectPath), "romania-trains/current.json": new TextEncoder().encode(JSON.stringify({ ...pointer, key })) } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export const seed = async (): Promise<Seed> => {
  const f = fake([]);
  const loaded = await buildDeps({ now: () => NOW, dataGov: { fetch: f, sleep: async () => undefined } }).timetables.loaded();
  return seedOf(encodeSnapshot(loaded), sourceOf({ wanted: [], skipped: loaded.skipped }, loaded.checkedAt, loaded.failures));
};

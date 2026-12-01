/**
 * Retention: snapshots older than DRIVE_REPLICA_SNAPSHOT_DAYS go, and then
 * every blob that neither the current manifest nor a kept snapshot refers to
 * (unless a kept snapshot cannot be read: then no blob goes this time).
 * A file deleted or overwritten on Drive can so still be read, as it was, for
 * as long as a snapshot remembers it.
 */
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

import { dayOf, isDay, type Manifest, type ManifestEntry, OBJECTS_DIR, referencedBlobs, SNAPSHOTS_DIR, TEXT_DIR, TMP_DIR } from "../store.js";

const gunzipAsync = promisify(gunzip);

const SUFFIX = ".json.gz";

const listDir = async (dir: string): Promise<readonly string[]> => readdir(dir).catch(() => []);

/** The days snapshots exist for, oldest first. */
export const snapshotDays = async (root: string): Promise<readonly string[]> =>
  (await listDir(join(root, SNAPSHOTS_DIR)))
    .filter((name) => name.endsWith(SUFFIX) && isDay(name.slice(0, -SUFFIX.length)))
    .map((name) => name.slice(0, -SUFFIX.length))
    .sort();

/** The first day kept: today and the days before it, `keep` days in all. */
export const firstKeptDay = (today: Date, keep: number): string => dayOf(new Date(today.getTime() - (keep - 1) * 86_400_000));

export type GcResult = {
  readonly snapshotsRemoved: number;
  readonly objectsRemoved: number;
  readonly textsRemoved: number;
  /** True when a kept snapshot could not be read: what it holds is unknown, so nothing was swept. */
  readonly sweepSkipped: boolean;
};

export const collectGarbage = async (root: string, current: readonly ManifestEntry[], { today, keepDays }: { readonly today: Date; readonly keepDays: number }): Promise<GcResult> => {
  const first = firstKeptDay(today, keepDays);
  let snapshotsRemoved = 0;
  let sweepSkipped = false;
  const refs = { objects: new Set<string>(), text: new Set<string>() };
  referencedBlobs(current, refs);
  for (const day of await snapshotDays(root)) {
    const file = join(root, SNAPSHOTS_DIR, `${day}${SUFFIX}`);
    if (day < first) {
      await rm(file, { force: true });
      snapshotsRemoved++;
      continue;
    }
    // A kept snapshot that cannot be read may hold blobs nothing else does: no sweep this run, rather than delete them.
    const manifest = await readFile(file)
      .then(async (zipped) => JSON.parse((await gunzipAsync(zipped)).toString("utf8")) as Manifest)
      .catch(() => undefined);
    if (manifest && Array.isArray(manifest.entries)) referencedBlobs(manifest.entries, refs);
    else sweepSkipped = true;
  }
  const sweep = async (dir: string, keep: ReadonlySet<string>): Promise<number> => {
    let removed = 0;
    for (const shard of await listDir(join(root, dir))) {
      for (const name of await listDir(join(root, dir, shard))) {
        if (keep.has(name)) continue;
        await rm(join(root, dir, shard, name), { force: true });
        removed++;
      }
    }
    return removed;
  };
  if (sweepSkipped) return { snapshotsRemoved, objectsRemoved: 0, textsRemoved: 0, sweepSkipped };
  return { snapshotsRemoved, objectsRemoved: await sweep(OBJECTS_DIR, refs.objects), textsRemoved: await sweep(TEXT_DIR, refs.text), sweepSkipped };
};

/** Partial files a stopped sync left behind. Only the writer calls this, under its lock. */
export const clearTmp = async (root: string): Promise<void> => {
  for (const name of await listDir(join(root, TMP_DIR))) await rm(join(root, TMP_DIR, name), { force: true, recursive: true });
};

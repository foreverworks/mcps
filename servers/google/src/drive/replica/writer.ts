/**
 * The write side of the store's format: how a file gets into the replica. Only
 * the sync calls these (and tests building a replica). Every write lands in
 * tmp/ first and is renamed into place, so a reader on another process, or on
 * a read-only mount, never sees half a file.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

import {
  type Blob,
  type Manifest,
  manifestPath,
  OBJECTS_DIR,
  objectPath,
  sha256Of,
  SNAPSHOTS_DIR,
  snapshotPath,
  type Status,
  statusPath,
  TEXT_DIR,
  textPath,
  TMP_DIR,
} from "./store.js";

const gzipAsync = promisify(gzip);

/** A fresh name in tmp/, on the replica's own filesystem so that the rename into place is atomic. */
export const tempFile = (root: string, hint = "part"): string => join(root, TMP_DIR, `${hint}-${process.pid}-${randomBytes(8).toString("hex")}`);

export const ensureLayout = async (root: string): Promise<void> => {
  for (const dir of [OBJECTS_DIR, TEXT_DIR, SNAPSHOTS_DIR, TMP_DIR]) await mkdir(join(root, dir), { recursive: true });
};

/** Writes a file and flushes it to disk before returning: a rename of it afterwards cannot outlive its bytes. */
const writeSynced = async (path: string, data: string | Uint8Array): Promise<void> => {
  const handle = await open(path, "w");
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/** Flushes an existing file (a download the streamer wrote) to disk. */
const syncFile = async (path: string): Promise<void> => {
  const handle = await open(path, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/** Writes `data` to `target` by way of tmp/: whole or not at all, and on disk before it is named. */
export const writeAtomic = async (root: string, target: string, data: string | Uint8Array): Promise<void> => {
  const temp = tempFile(root);
  try {
    await writeSynced(temp, data);
    await mkdir(dirname(target), { recursive: true });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
};

/**
 * The same, with the temp file beside `target` instead of in tmp/: for a target
 * that may live on another filesystem than the replica (the sync's state
 * directory), where a rename from tmp/ would fail with EXDEV.
 */
export const writeAtomicBeside = async (target: string, data: string | Uint8Array): Promise<void> => {
  const temp = `${target}.${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
  try {
    await mkdir(dirname(target), { recursive: true });
    await writeSynced(temp, data);
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
};

const exists = async (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** Moves a finished temp file into the store under its SHA-256; a blob already there is kept and the temp dropped. */
export const adoptObject = async (root: string, temp: string, blob: Blob): Promise<Blob> => {
  const target = objectPath(root, blob.sha256);
  if (await exists(target)) {
    await rm(temp, { force: true });
    return blob;
  }
  await syncFile(temp);
  await mkdir(dirname(target), { recursive: true });
  await rename(temp, target);
  return blob;
};

const putBlob = async (root: string, path: (root: string, sha: string) => string, data: Uint8Array): Promise<Blob> => {
  const blob = { sha256: sha256Of(data), bytes: data.length };
  const target = path(root, blob.sha256);
  if (!(await exists(target))) await writeAtomic(root, target, data);
  return blob;
};

export const putObject = (root: string, bytes: Uint8Array): Promise<Blob> => putBlob(root, objectPath, bytes);

export const putText = (root: string, text: string): Promise<Blob> => putBlob(root, textPath, Buffer.from(text, "utf8"));

export const publishManifest = (root: string, manifest: Manifest): Promise<void> => writeAtomic(root, manifestPath(root), JSON.stringify(manifest));

export const writeStatus = (root: string, status: Status): Promise<void> => writeAtomic(root, statusPath(root), `${JSON.stringify(status, null, 2)}\n`);

/** The manifest as the day's snapshot: rewritten on every publish that day, so it ends as the day's last state. */
export const writeSnapshot = async (root: string, day: string, manifest: Manifest): Promise<void> =>
  writeAtomic(root, snapshotPath(root, day), await gzipAsync(Buffer.from(JSON.stringify(manifest), "utf8")));

/**
 * The read side of the replica: what the server's replica tools stand on. It
 * opens files and nothing else (no lock, no temp file, no write), so it works
 * through a read-only mount while the sync replaces files under it.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

import { configError, fail, notFoundError } from "../domain/errors.js";
import {
  type Blob,
  FORMAT_VERSION,
  isDay,
  type Manifest,
  type ManifestEntry,
  manifestPath,
  objectPath,
  SNAPSHOTS_DIR,
  snapshotPath,
  type Status,
  statusPath,
  textPath,
} from "./store.js";

const gunzipAsync = promisify(gunzip);

/** A manifest, indexed for the questions the tools ask. */
export type ReplicaView = {
  readonly manifest: Manifest;
  readonly byId: ReadonlyMap<string, ManifestEntry>;
  /** A folder's direct children, by the folder's id, sorted by name. */
  readonly children: ReadonlyMap<string, readonly ManifestEntry[]>;
  /** The day of the snapshot this view reads, when it is not the current manifest. */
  readonly asOf?: string;
};

/** How fresh an answer is: carried by every replica tool's result. */
export type Freshness = {
  readonly synced_at: string | null;
  readonly age_seconds: number | null;
  readonly stale: boolean;
  /** False when the last sync cycle failed, whatever the age. */
  readonly sync_ok: boolean;
  readonly phase: "initial" | "steady" | "unknown";
  /** Set when the answer reads a dated snapshot rather than the current manifest. */
  readonly as_of?: string;
  /** Why this answer is not fresh, in words, when it is not. */
  readonly note?: string;
};

export const indexOf = (manifest: Manifest, asOf?: string): ReplicaView => {
  const byId = new Map<string, ManifestEntry>();
  const children = new Map<string, ManifestEntry[]>();
  for (const entry of manifest.entries) {
    byId.set(entry.id, entry);
    for (const parent of entry.parents) {
      const list = children.get(parent);
      if (list) list.push(entry);
      else children.set(parent, [entry]);
    }
  }
  for (const list of children.values()) list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { manifest, byId, children, ...(asOf === undefined ? {} : { asOf }) };
};

const parseManifest = (text: string, where: string): Manifest => {
  const parsed = JSON.parse(text) as Partial<Manifest>;
  if (parsed.version !== FORMAT_VERSION || !Array.isArray(parsed.entries)) {
    return fail(configError(`${where} is not a version ${FORMAT_VERSION} replica manifest`));
  }
  return parsed as Manifest;
};

const missing = (code: unknown): boolean => code === "ENOENT" || code === "ENOTDIR";

export type Replica = {
  readonly root: string;
  /** The current manifest, read again only when the file changed. */
  readonly current: () => Promise<ReplicaView>;
  /** The manifest as it stood at the end of a day (UTC), from its snapshot. */
  readonly asOf: (day: string) => Promise<ReplicaView>;
  /** One or the other: what an `as_of` argument means. */
  readonly view: (asOf?: string) => Promise<ReplicaView>;
  readonly status: () => Promise<Status | undefined>;
  /** The days a snapshot exists for, oldest first. */
  readonly snapshotDays: () => Promise<readonly string[]>;
  readonly freshness: (asOf?: string) => Promise<Freshness>;
  /** The extracted text of an entry, or null when it has none. */
  readonly text: (entry: ManifestEntry) => Promise<string | null>;
  /** Where a blob's bytes are on disk. */
  readonly objectFile: (blob: Blob) => string;
};

export const openReplica = (root: string, { staleSeconds, now = () => new Date() }: { readonly staleSeconds: number; readonly now?: () => Date }): Replica => {
  let cached: { readonly key: string; readonly view: ReplicaView } | undefined;
  const snapshots = new Map<string, ReplicaView>();

  const current = async (): Promise<ReplicaView> => {
    const file = manifestPath(root);
    const info = await stat(file).catch((error: NodeJS.ErrnoException) =>
      missing(error.code) ? fail(notFoundError(`the Drive replica has no manifest yet (${file}): its first sync has not published one`)) : Promise.reject(error),
    );
    const key = `${info.ino}:${info.size}:${info.mtimeMs}`;
    if (cached?.key === key) return cached.view;
    const view = indexOf(parseManifest(await readFile(file, "utf8"), file));
    cached = { key, view };
    return view;
  };

  const asOf = async (day: string): Promise<ReplicaView> => {
    const file = snapshotPath(root, day);
    const known = snapshots.get(day);
    if (known) return known;
    const zipped = await readFile(file).catch((error: NodeJS.ErrnoException) =>
      missing(error.code) ? fail(notFoundError(`the Drive replica has no snapshot for ${day}: snapshots are kept for DRIVE_REPLICA_SNAPSHOT_DAYS days`)) : Promise.reject(error),
    );
    const view = indexOf(parseManifest((await gunzipAsync(zipped)).toString("utf8"), file), day);
    // A past day's snapshot changes only while that day is today; keep a few, drop the oldest.
    if (day !== now().toISOString().slice(0, 10)) {
      snapshots.set(day, view);
      if (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value as string);
    }
    return view;
  };

  const status = async (): Promise<Status | undefined> => {
    const text = await readFile(statusPath(root), "utf8").catch((error: NodeJS.ErrnoException) => (missing(error.code) ? undefined : Promise.reject(error)));
    return text === undefined ? undefined : (JSON.parse(text) as Status);
  };

  const snapshotDays = async (): Promise<readonly string[]> => {
    const names = await readdir(join(root, SNAPSHOTS_DIR)).catch((error: NodeJS.ErrnoException) => (missing(error.code) ? [] : Promise.reject(error)));
    return names.flatMap((name) => (name.endsWith(".json.gz") && isDay(name.slice(0, -8)) ? [name.slice(0, -8)] : [])).sort();
  };

  const freshness = async (day?: string): Promise<Freshness> => {
    const found = await status();
    const asOfPart = day === undefined ? {} : { as_of: day };
    if (!found) {
      return { synced_at: null, age_seconds: null, stale: true, sync_ok: false, phase: "unknown", ...asOfPart, note: "the replica has no status.json: its sync has not completed a cycle" };
    }
    const age = found.syncedAt === null ? null : Math.max(0, Math.round((now().getTime() - Date.parse(found.syncedAt)) / 1000));
    const stale = age === null || age > staleSeconds;
    const notes = [
      ...(age === null ? ["the sync has not completed a cycle yet"] : stale ? [`last synced ${age} s ago, past DRIVE_REPLICA_STALE_SECONDS (${staleSeconds})`] : []),
      ...(found.ok ? [] : [`the last sync cycle failed${found.error ? `: ${found.error.message}` : ""}`]),
      ...(found.phase === "initial" ? [`the first pull is still running: ${found.pending} files have no content yet`] : []),
    ];
    return {
      synced_at: found.syncedAt,
      age_seconds: age,
      stale,
      sync_ok: found.ok,
      phase: found.phase,
      ...asOfPart,
      ...(notes.length > 0 ? { note: `${notes.join("; ")}. Pass live: true to read a file from Drive itself.` } : {}),
    };
  };

  return {
    root,
    current,
    asOf,
    view: (day) => (day === undefined ? current() : asOf(day)),
    status,
    snapshotDays,
    freshness,
    text: async (entry) => (entry.text === null ? null : readFile(textPath(root, entry.text.sha256), "utf8")),
    objectFile: (blob) => objectPath(root, blob.sha256),
  };
};

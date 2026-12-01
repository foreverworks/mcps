/**
 * The replica's on-disk format: the one module both sides agree on.
 *
 * A replica is a directory (DRIVE_REPLICA_ROOT) that ONE process writes, the
 * sync runner (`drive-replica sync`), and any number of processes read, the
 * server's replica tools among them, possibly through a read-only mount:
 *
 *   manifest.json                  every item of My Drive, one entry each, replaced by rename
 *   status.json                    freshness, replaced by rename at the end of every cycle
 *   objects/<aa>/<sha256>          file bytes and native exports, by the SHA-256 of their bytes
 *   text/<aa>/<sha256>             extracted UTF-8 text, by the SHA-256 of the text
 *   snapshots/<YYYY-MM-DD>.json.gz the manifest as it stood at the end of that day (UTC)
 *   tmp/                           the sync's partial files; readers ignore it
 *   .sync/                         the sync's own state (DRIVE_REPLICA_STATE_DIR by default; may be elsewhere)
 *   .writer.lock                   held by the one running sync
 *
 * Content addressing is what makes a rename or a move on Drive free (no bytes
 * move, only the manifest changes) and stores duplicates once. Every file is
 * written in tmp/, flushed and renamed into place, so a reader sees a whole file or none.
 *
 * Why one JSON manifest rather than a database: a reader on a read-only mount
 * cannot take the locks SQLite's WAL needs, and a manifest replaced by rename
 * is consistent by construction. Its cost is parsing it whole: about 500 bytes
 * an entry, so 10,000 entries are some 5 MB, read in tens of milliseconds and
 * cached until the file changes. Past roughly 100,000 entries (50 MB) a reader's
 * first call grows slow and this format should be replaced.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";

import { fail, inputError } from "../domain/errors.js";

export const FORMAT_VERSION = 1;

export const MANIFEST_FILE = "manifest.json";
export const STATUS_FILE = "status.json";
export const OBJECTS_DIR = "objects";
export const TEXT_DIR = "text";
export const SNAPSHOTS_DIR = "snapshots";
export const TMP_DIR = "tmp";
export const DEFAULT_STATE_DIR = ".sync";

/**
 * Whether an item's content is in the replica.
 * - ok: it is (for a folder: always).
 * - excluded: under a DRIVE_REPLICA_EXCLUDE path; metadata only.
 * - too_large: over DRIVE_REPLICA_MAX_FILE_BYTES; metadata only.
 * - export_failed: a Google file Drive would not export (over its 10 MB export limit, or a type with no export).
 * - pending: its current content has not arrived yet (the first pull, or a download that failed and is retried).
 */
export const CONTENT_STATES = ["ok", "excluded", "too_large", "export_failed", "pending"] as const;
export type ContentState = (typeof CONTENT_STATES)[number];

/** Bytes in the store, named by their SHA-256. */
export type Blob = { readonly sha256: string; readonly bytes: number };

/** A further rendering of a Google file beside its main export (a Doc's Markdown). */
export type Extra = Blob & { readonly format: string };

export type ManifestEntry = {
  readonly id: string;
  readonly name: string;
  /** Its path under My Drive, names joined by "/" ("" for none: the root itself). A name that holds a "/" makes this ambiguous; the id is not. */
  readonly path: string;
  readonly parents: readonly string[];
  readonly mimeType: string;
  readonly folder: boolean;
  /** Drive's size in bytes; null for a Google file or a folder, which have none. */
  readonly size: number | null;
  /** Drive's own checksums of the file's bytes; null for Google files and folders. */
  readonly md5: string | null;
  readonly sha256: string | null;
  readonly modifiedTime: string | null;
  readonly state: ContentState;
  /** The bytes stored: the file itself, or a Google file's main export. Null unless state is ok. */
  readonly object: Blob | null;
  /** The format of `object` for a Google file ("docx", "xlsx", "pptx", "svg"); null for any other file. */
  readonly exportFormat: string | null;
  readonly extras: readonly Extra[];
  /** Its text, for grep and reads; null when none could be extracted (an image, a zip). */
  readonly text: Blob | null;
  /** Why the state is not ok, in words. */
  readonly reason?: string;
};

export type Manifest = {
  readonly version: typeof FORMAT_VERSION;
  /** When this manifest was published. */
  readonly generatedAt: string;
  /** When the changes position it reflects was read. */
  readonly cursorAt: string;
  /** My Drive's root folder id: the one item with no path. */
  readonly rootId: string;
  readonly entries: readonly ManifestEntry[];
};

export type Counts = {
  readonly files: number;
  readonly folders: number;
} & Readonly<Record<ContentState, number>>;

/** status.json: the freshness contract (mcps#27, "Interface frozen"). */
export type Status = {
  readonly version: typeof FORMAT_VERSION;
  readonly ok: boolean;
  readonly phase: "initial" | "steady";
  readonly syncedAt: string | null;
  readonly cursorAt: string | null;
  readonly lastCycleAt: string;
  readonly error?: { readonly at: string; readonly message: string };
  readonly pending: number;
  readonly counts: Counts;
  readonly intervalSeconds: number;
};

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * A blob's path, from a name that is checked first: a manifest is data, and a
 * damaged or hostile one must not lead a reader outside the store.
 */
const blobPath = (root: string, dir: string, sha256: string): string =>
  SHA256.test(sha256) ? join(root, dir, sha256.slice(0, 2), sha256) : fail(inputError(`"${sha256.slice(0, 80)}" is not a SHA-256 in the replica`));

export const objectPath = (root: string, sha256: string): string => blobPath(root, OBJECTS_DIR, sha256);
export const textPath = (root: string, sha256: string): string => blobPath(root, TEXT_DIR, sha256);

export const manifestPath = (root: string): string => join(root, MANIFEST_FILE);
export const statusPath = (root: string): string => join(root, STATUS_FILE);

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A day as the snapshots name it: YYYY-MM-DD, UTC. */
export const isDay = (value: string): boolean => DAY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

export const snapshotPath = (root: string, day: string): string =>
  isDay(day) ? join(root, SNAPSHOTS_DIR, `${day}.json.gz`) : fail(inputError(`"${day.slice(0, 40)}" is not a day (YYYY-MM-DD)`));

export const dayOf = (instant: Date): string => instant.toISOString().slice(0, 10);

export const sha256Of = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

export const countsOf = (entries: readonly ManifestEntry[]): Counts => {
  const counts: Record<string, number> = { files: 0, folders: 0, ok: 0, excluded: 0, too_large: 0, export_failed: 0, pending: 0 };
  for (const entry of entries) {
    if (entry.folder) {
      counts["folders"] = (counts["folders"] ?? 0) + 1;
      continue;
    }
    counts["files"] = (counts["files"] ?? 0) + 1;
    counts[entry.state] = (counts[entry.state] ?? 0) + 1;
  }
  return counts as Counts;
};

/** Every blob a manifest refers to, by store directory: what garbage collection keeps. */
export const referencedBlobs = (entries: readonly ManifestEntry[], into: { readonly objects: Set<string>; readonly text: Set<string> }): void => {
  for (const entry of entries) {
    if (entry.object) into.objects.add(entry.object.sha256);
    for (const extra of entry.extras) into.objects.add(extra.sha256);
    if (entry.text) into.text.add(entry.text.sha256);
  }
};

/**
 * A Drive for the replica sync's tests: items, their bytes, a changes feed,
 * and the failures the sync must survive. Every call is counted, so a test can
 * say that a rename downloaded nothing.
 */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";

import { FOLDER_MIME } from "../../../src/drive/domain/entries.js";
import { apiError, fail } from "../../../src/drive/domain/errors.js";
import type { Item, ItemChange, ReplicaDrive } from "../../../src/drive/replica/sync/api.js";

export const ROOT = "root-id";

const md5 = (bytes: Uint8Array): string => createHash("md5").update(bytes).digest("hex");
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

type Stored = { item: Item; bytes?: Uint8Array; exports?: Record<string, Uint8Array | "too_large"> };

export const makeFakeDrive = () => {
  const items = new Map<string, Stored>();
  const log: ItemChange[] = [];
  let clock = 0;
  const calls = { downloads: [] as string[], exports: [] as string[], lists: 0, changes: 0 };
  /** Bytes served instead of the real ones, once: a download damaged on the way. */
  const corrupt = new Map<string, Uint8Array>();
  /** Downloads and exports Drive refuses, with the status and reason it gives. */
  const refusedDownloads = new Map<string, { status: number; reason?: string }>();
  const refusedExports = new Map<string, { status: number; reason?: string }>();
  let recording = true;
  let refuseCursor = false;
  let failChanges: string | undefined;

  const stamp = (): string => new Date(Date.UTC(2030, 0, 1, 0, 0, clock++)).toISOString();

  const record = (id: string): void => {
    if (!recording) return;
    const stored = items.get(id);
    log.push({ id, item: stored ? stored.item : null });
  };

  const put = (id: string, fields: Partial<Item> & { name: string; mimeType: string; parents?: readonly string[] }, content?: string | Uint8Array): Item => {
    const bytes = content === undefined ? undefined : typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const item: Item = {
      id,
      name: fields.name,
      mimeType: fields.mimeType,
      parents: fields.parents ?? [ROOT],
      size: bytes ? bytes.length : null,
      modifiedTime: fields.modifiedTime ?? stamp(),
      md5: bytes ? md5(bytes) : null,
      sha256: bytes && fields.sha256 !== null ? sha256(bytes) : null,
    };
    const exports = items.get(id)?.exports;
    items.set(id, { item, ...(bytes ? { bytes } : {}), ...(exports ? { exports } : {}) });
    record(id);
    return item;
  };

  const drive: ReplicaDrive = {
    rootId: async () => ROOT,
    startPageToken: async () => String(log.length),
    listPage: async (pageToken) => {
      calls.lists++;
      const all = [...items.values()].map((s) => ({ id: s.item.id, item: s.item }));
      const start = pageToken ? Number(pageToken) : 0;
      const page = all.slice(start, start + 2);
      return { items: page, ...(start + 2 < all.length ? { nextPageToken: String(start + 2) } : {}) };
    },
    changes: async (pageToken) => {
      calls.changes++;
      if (failChanges) return fail(apiError(500, failChanges));
      if (refuseCursor) {
        refuseCursor = false;
        return fail(apiError(400, "Invalid Value", { reason: "invalid" }));
      }
      const start = Number(pageToken);
      const page = log.slice(start, start + 2);
      const end = start + page.length;
      return end < log.length ? { changes: page, nextPageToken: String(end) } : { changes: page, newStartPageToken: String(end) };
    },
    downloadTo: async (id, file) => {
      calls.downloads.push(id);
      const refused = refusedDownloads.get(id);
      if (refused) return fail(apiError(refused.status, "Drive refused the download", refused.reason ? { reason: refused.reason } : {}));
      const stored = items.get(id);
      if (!stored?.bytes) return fail(apiError(404, `no file ${id}`));
      const bytes = corrupt.get(id) ?? stored.bytes;
      corrupt.delete(id);
      await writeFile(file, bytes);
      return { bytes: bytes.length, sha256: sha256(bytes), md5: md5(bytes) };
    },
    exportBytes: async (id, mimeType) => {
      calls.exports.push(`${id}:${mimeType}`);
      const refused = refusedExports.get(id);
      if (refused) return fail(apiError(refused.status, "Drive refused the export", refused.reason ? { reason: refused.reason } : {}));
      const out = items.get(id)?.exports?.[mimeType];
      if (out === "too_large") return fail(apiError(403, "This file is too large to be exported.", { reason: "exportSizeLimitExceeded" }));
      if (out === undefined) return fail(apiError(400, `no export ${mimeType}`));
      return out;
    },
  };

  return {
    drive,
    calls,
    folder: (id: string, name: string, parents: readonly string[] = [ROOT]) => put(id, { name, mimeType: FOLDER_MIME, parents }),
    file: (id: string, name: string, content: string | Uint8Array, parents: readonly string[] = [ROOT], mimeType = "text/plain", options: { sha256?: null } = {}) =>
      put(id, { name, mimeType, parents, ...options }, content),
    /** A Google file: its metadata, and what each export format answers. */
    native: (id: string, name: string, mimeType: string, exports: Record<string, string | Uint8Array | "too_large">, parents: readonly string[] = [ROOT]) => {
      items.set(id, { item: items.get(id)?.item ?? ({} as Item), exports: Object.fromEntries(Object.entries(exports).map(([k, v]) => [k, typeof v === "string" && v !== "too_large" ? Buffer.from(v) : v])) as Record<string, Uint8Array | "too_large"> });
      return put(id, { name, mimeType, parents });
    },
    rename: (id: string, name: string) => {
      const stored = items.get(id) as Stored;
      stored.item = { ...stored.item, name };
      record(id);
    },
    move: (id: string, parents: readonly string[]) => {
      const stored = items.get(id) as Stored;
      stored.item = { ...stored.item, parents };
      record(id);
    },
    /** Trashed and deleted read the same to the sync: a change whose item is gone. */
    remove: (id: string) => {
      items.delete(id);
      record(id);
    },
    /** From now on Drive answers this file's download with this status and reason, until `allowDownload`. */
    refuseDownload: (id: string, status: number, reason?: string) => refusedDownloads.set(id, { status, ...(reason ? { reason } : {}) }),
    allowDownload: (id: string) => refusedDownloads.delete(id),
    refuseExport: (id: string, status: number, reason?: string) => refusedExports.set(id, { status, ...(reason ? { reason } : {}) }),
    allowExport: (id: string) => refusedExports.delete(id),
    /** Changes made inside `change` never reach the changes feed: Drive missing a report. */
    unreported: (change: () => void) => {
      recording = false;
      try {
        change();
      } finally {
        recording = true;
      }
    },
    corruptNext: (id: string, bytes: string) => corrupt.set(id, Buffer.from(bytes)),
    refuseCursorOnce: () => {
      refuseCursor = true;
    },
    failChanges: (message: string | undefined) => {
      failChanges = message;
    },
    /** A change Drive reports for an item outside My Drive: shared with the user, never added. */
    sharedWithMe: (id: string, name: string, content: string) => put(id, { name, mimeType: "text/plain", parents: ["someone-elses-folder"] }, content),
  };
};

export type FakeDrive = ReturnType<typeof makeFakeDrive>;

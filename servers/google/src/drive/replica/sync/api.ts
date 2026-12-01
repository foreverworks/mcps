/**
 * The sync's Drive client. It has GET methods only, by construction: it is
 * built from a request function that cannot send anything else, so no bug in
 * the sync can change a file on Drive. The replica is pull-only.
 */
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { liveFetch, type Query } from "@foreverworks/mcp-kit";

import type { RawFile } from "../../domain/entries.js";
import { apiError, asAppError, fail } from "../../domain/errors.js";
import { reasonOf, type Request, type Tokens } from "../../../infra/httpJson.js";
import { backoffMs, isRateLimited, isRetryable, RETRY_ATTEMPTS, retryAfterSeconds } from "../../../infra/retry.js";

const DRIVE = "https://www.googleapis.com/drive/v3";

/**
 * What the sync reads of every item. `driveId` is set on an item of a shared
 * drive, which the replica skips; the rest is the manifest's.
 */
export const ITEM_FIELDS = "id,name,mimeType,parents,size,modifiedTime,trashed,md5Checksum,sha256Checksum,driveId";

/** The item, as the sync keeps it: Drive's fields and nothing else. */
export type Item = {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly parents: readonly string[];
  readonly size: number | null;
  readonly modifiedTime: string | null;
  readonly md5: string | null;
  readonly sha256: string | null;
};

export type ItemChange = { readonly id: string; readonly item: Item | null };

export type ChangePage = {
  readonly changes: readonly ItemChange[];
  readonly nextPageToken?: string;
  readonly newStartPageToken?: string;
};

/** Bytes written to a file, and Drive-comparable hashes of them. */
export type Received = { readonly bytes: number; readonly sha256: string; readonly md5: string };

export type ReplicaDrive = {
  readonly rootId: () => Promise<string>;
  readonly startPageToken: () => Promise<string>;
  /** One page of every item the user's corpus holds (My Drive and shared-with-me), trashed ones left out. */
  readonly listPage: (pageToken?: string) => Promise<{ readonly items: readonly ItemChange[]; readonly nextPageToken?: string }>;
  readonly changes: (pageToken: string) => Promise<ChangePage>;
  /** A file's bytes, streamed to `file` and hashed on the way. */
  readonly downloadTo: (id: string, file: string, signal?: AbortSignal) => Promise<Received>;
  /** A Google file rendered as `mimeType`; Drive caps an export at 10 MB. */
  readonly exportBytes: (id: string, mimeType: string) => Promise<Uint8Array>;
};

/**
 * An item from Drive's answer, or null when the replica has no business with
 * it: trashed, or on a shared drive. A change that removes an item and one
 * that trashes it read the same here.
 */
export const itemOf = (raw: RawFile & { readonly driveId?: string | null }): Item | null => {
  if (raw.trashed || raw.driveId || !raw.id || !raw.name || !raw.mimeType) return null;
  return {
    id: raw.id,
    name: raw.name,
    mimeType: raw.mimeType,
    parents: [...(raw.parents ?? [])],
    size: raw.size == null ? null : Number(raw.size),
    modifiedTime: raw.modifiedTime ?? null,
    md5: raw.md5Checksum ?? null,
    sha256: raw.sha256Checksum ?? null,
  };
};

const changeOf = (fileId: string, removed: boolean, file: RawFile | undefined): ItemChange => ({
  id: fileId,
  item: removed || file === undefined ? null : itemOf(file),
});

type Get = <T>(url: string, query: Query, as?: "json" | "bytes") => Promise<T>;

/** A GET and only a GET, on the server's request layer (retries, quota backoff, token renewal). */
export const getOnly =
  (request: Request): Get =>
  <T>(url: string, query: Query, as: "json" | "bytes" = "json") =>
    request<T>(url, { method: "GET", query, as });

export type Streamer = (url: string, file: string, signal?: AbortSignal) => Promise<Received>;

/**
 * A GET whose body goes to a file rather than into memory: a file may be as
 * large as DRIVE_REPLICA_MAX_FILE_BYTES. Retries as the request layer does (a
 * rate limit, a 5xx, a dropped connection), renews the token once on a 401,
 * and starts the file over on each attempt.
 */
export const makeStreamer =
  (tokens: Tokens, { fetchImpl = liveFetch, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) }: { readonly fetchImpl?: typeof fetch; readonly sleep?: (ms: number) => Promise<unknown> } = {}): Streamer =>
  async (url, file, signal) => {
    let renewed = false;
    let renewNow = false;
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= RETRY_ATTEMPTS - 1;
      const token = renewNow ? await tokens.force() : await tokens.get();
      renewNow = false;
      let response: Response;
      try {
        response = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, ...(signal ? { signal } : {}) });
      } catch (cause) {
        if (signal?.aborted || last) throw cause;
        await sleep(backoffMs(attempt, undefined));
        continue;
      }
      if (response.status === 401 && !renewed) {
        renewed = true;
        renewNow = true;
        attempt--;
        continue;
      }
      if (!response.ok || response.body === null) {
        const body: unknown = await response.json().catch(() => undefined);
        const reason = reasonOf(body);
        if (!last && isRetryable(response.status, reason)) {
          await sleep(Math.max(isRateLimited(response.status, reason) ? 22_000 : 0, backoffMs(attempt, retryAfterSeconds(response.headers.get("Retry-After")))));
          continue;
        }
        return fail(apiError(response.status, `Google Drive rejected GET ${url.split("?")[0]}`, { reason, body }));
      }
      const sha256 = createHash("sha256");
      const md5 = createHash("md5");
      let bytes = 0;
      const hash = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          sha256.update(chunk);
          md5.update(chunk);
          bytes += chunk.length;
          done(null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), hash, createWriteStream(file));
        return { bytes, sha256: sha256.digest("hex"), md5: md5.digest("hex") };
      } catch (cause) {
        await rm(file, { force: true });
        if (signal?.aborted || last) throw cause;
        await sleep(backoffMs(attempt, undefined));
      }
    }
  };

export const makeReplicaDrive = (get: Get, stream: Streamer): ReplicaDrive => ({
  rootId: async () => (await get<RawFile>(`${DRIVE}/files/root`, { fields: "id" })).id ?? fail(apiError(0, "Drive returned no id for the root folder")),
  startPageToken: async () =>
    (await get<{ readonly startPageToken?: string }>(`${DRIVE}/changes/startPageToken`, {})).startPageToken ?? fail(apiError(0, "Drive returned no startPageToken")),
  listPage: async (pageToken) => {
    const page = await get<{ readonly files?: readonly RawFile[]; readonly nextPageToken?: string }>(`${DRIVE}/files`, {
      q: "trashed = false",
      corpora: "user",
      spaces: "drive",
      pageSize: 1000,
      fields: `nextPageToken,files(${ITEM_FIELDS})`,
      pageToken,
    });
    return {
      items: (page.files ?? []).flatMap((file) => (file.id ? [changeOf(file.id, false, file)] : [])),
      ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
    };
  },
  changes: async (pageToken) => {
    const body = await get<{
      readonly changes?: readonly { readonly fileId?: string; readonly removed?: boolean; readonly file?: RawFile }[];
      readonly nextPageToken?: string;
      readonly newStartPageToken?: string;
    }>(`${DRIVE}/changes`, {
      pageToken,
      pageSize: 1000,
      spaces: "drive",
      includeRemoved: "true",
      fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${ITEM_FIELDS}))`,
    });
    return {
      changes: (body.changes ?? []).flatMap((c) => (c.fileId ? [changeOf(c.fileId, c.removed ?? false, c.file)] : [])),
      ...(body.nextPageToken ? { nextPageToken: body.nextPageToken } : {}),
      ...(body.newStartPageToken ? { newStartPageToken: body.newStartPageToken } : {}),
    };
  },
  downloadTo: (id, file, signal) => stream(`${DRIVE}/files/${encodeURIComponent(id)}?alt=media`, file, signal),
  exportBytes: (id, mimeType) => get<Uint8Array>(`${DRIVE}/files/${encodeURIComponent(id)}/export`, { mimeType }, "bytes"),
});

/** Drive refused the cursor: it expired or was never valid. The sync then lists everything again. */
export const isInvalidCursor = (thrown: unknown): boolean => {
  const error = asAppError(thrown);
  return error?.kind === "api" && (error.status === 400 || error.status === 404 || error.status === 410);
};

/**
 * One job: bring one file's current content into the store, verified, with its
 * text beside it. A download is checked against Drive's own checksum before it
 * is adopted; a file whose bytes do not match is never stored.
 */
import { readFile, rm } from "node:fs/promises";

import { asAppError } from "../../domain/errors.js";
import { extractText } from "../extract.js";
import { type Blob, type Extra, type ManifestEntry, objectPath } from "../store.js";
import { adoptObject, putObject, putText, tempFile } from "../writer.js";
import type { ReplicaDrive } from "./api.js";
import { completed, failed, type Job } from "./plan.js";

/** Text is extracted from files up to this size; a larger one is stored and read whole, but not searched. */
export const MAX_EXTRACT_BYTES = 64 * 1024 * 1024;

/** How a job ended: its entry as the manifest will show it, and whether it should be tried again. */
export type Outcome = { readonly entry: ManifestEntry; readonly retry: boolean; readonly error?: string };

/** Drive's reason when a Google file is over its 10 MB export limit. */
const EXPORT_TOO_LARGE = "exportSizeLimitExceeded";

/** Reasons that are Drive's final word on an export of this version of the file. */
const EXPORT_REFUSED = new Set([EXPORT_TOO_LARGE, "cannotExportFile", "fileNotExportable"]);

/** Reasons that are Drive's final word on a download of this file. */
const DOWNLOAD_REFUSED = new Set(["cannotDownloadFile", "cannotDownloadAbusiveFile", "fileNotDownloadable"]);

const refusedWith = (thrown: unknown, reasons: ReadonlySet<string>): { readonly status: number; readonly reason: string | undefined } | undefined => {
  const error = asAppError(thrown);
  if (error?.kind !== "api") return undefined;
  return error.status === 404 || (error.reason !== undefined && reasons.has(error.reason)) ? { status: error.status, reason: error.reason } : undefined;
};

const described = (refused: { readonly status: number; readonly reason: string | undefined }): string => `${refused.status}${refused.reason ? ` ${refused.reason}` : ""}`;

/**
 * Why Drive refused an export for good, or undefined for a failure that may
 * pass. Only what Drive says it will not do for this file is permanent: over
 * the 10 MB export limit, a type it will not render, a file that is gone.
 * Anything else (a 401, a quota or rate limit, a stray 400, a 5xx) is a
 * failure of the moment and is tried again.
 */
const refusal = (thrown: unknown): string | undefined => {
  const refused = refusedWith(thrown, EXPORT_REFUSED);
  if (refused === undefined) return undefined;
  return refused.reason === EXPORT_TOO_LARGE ? "over Google's 10 MB export limit" : `Drive refused the export (${described(refused)})`;
};

/** Why Drive will never let this account download the file, or undefined for a failure that may pass. */
const downloadRefusal = (thrown: unknown): string | undefined => {
  const refused = refusedWith(thrown, DOWNLOAD_REFUSED);
  return refused === undefined ? undefined : `Drive refused the download (${described(refused)}); read it live`;
};

const textOf = async (root: string, bytes: Uint8Array, entry: ManifestEntry): Promise<Blob | null> => {
  const text = await extractText(bytes, { mimeType: entry.mimeType, name: entry.name }).catch(() => null);
  return text === null || text.length === 0 ? null : putText(root, text);
};

/** The checksum mismatch, in words, or undefined when the bytes are Drive's. */
export const mismatch = (entry: ManifestEntry, got: { readonly bytes: number; readonly sha256: string; readonly md5: string }): string | undefined => {
  if (entry.size !== null && got.bytes !== entry.size) return `${got.bytes} bytes arrived, Drive says ${entry.size}`;
  if (entry.sha256 !== null && got.sha256 !== entry.sha256.toLowerCase()) return `SHA-256 ${got.sha256} does not match Drive's ${entry.sha256}`;
  if (entry.sha256 === null && entry.md5 !== null && got.md5 !== entry.md5.toLowerCase()) return `MD5 ${got.md5} does not match Drive's ${entry.md5}`;
  return undefined;
};

const download = async (root: string, drive: ReplicaDrive, entry: ManifestEntry, signal?: AbortSignal): Promise<Outcome> => {
  const temp = tempFile(root, "download");
  try {
    let got: Awaited<ReturnType<ReplicaDrive["downloadTo"]>>;
    try {
      got = await drive.downloadTo(entry.id, temp, signal);
    } catch (thrown) {
      const why = signal?.aborted ? undefined : downloadRefusal(thrown);
      if (why === undefined) throw thrown;
      // Recorded like a refused export: tried again only when the file's checksums or modification time change.
      return { entry: failed(entry, "export_failed", why), retry: false };
    }
    const wrong = mismatch(entry, got);
    // Rejected, not stored: the next cycle downloads it again, and the file stays pending until it matches.
    if (wrong !== undefined) return { entry: failed(entry, "pending", `the download was rejected: ${wrong}`), retry: true, error: `${entry.path}: ${wrong}` };
    const object = await adoptObject(root, temp, { sha256: got.sha256, bytes: got.bytes });
    const text = object.bytes <= MAX_EXTRACT_BYTES ? await textOf(root, await readFile(objectPath(root, object.sha256)), entry) : null;
    return { entry: completed(entry, object, [], text), retry: false };
  } finally {
    await rm(temp, { force: true });
  }
};

const exportFile = async (root: string, drive: ReplicaDrive, entry: ManifestEntry, job: Extract<Job, { kind: "export" }>): Promise<Outcome> => {
  const { plan } = job;
  let main: Uint8Array;
  try {
    main = await drive.exportBytes(entry.id, plan.main.mimeType);
  } catch (thrown) {
    const why = refusal(thrown);
    if (why === undefined) throw thrown;
    return { entry: failed(entry, "export_failed", `${why}; read it live`), retry: false };
  }
  const object = await putObject(root, main);
  const extras: Extra[] = [];
  let text: Blob | null = null;
  for (const extra of plan.extras) {
    // A further rendering Drive refuses is left out; the file is still kept, with its text from the main export.
    const bytes = await drive.exportBytes(entry.id, extra.mimeType).catch((thrown: unknown) => (refusal(thrown) === undefined ? Promise.reject(thrown) : undefined));
    if (bytes === undefined) continue;
    extras.push({ format: extra.format, ...(await putObject(root, bytes)) });
    if (plan.textFrom === extra.format) text = await putText(root, Buffer.from(bytes).toString("utf8"));
  }
  if (text === null) text = await textOf(root, main, { ...entry, mimeType: plan.main.mimeType, name: `${entry.name}.${plan.main.format}` });
  return { entry: completed(entry, object, extras, text), retry: false };
};

/** Runs one job. A failure that may pass (the network, a 5xx, a rate limit held through every retry) leaves the entry pending, to be tried again. */
export const runJob = async (root: string, drive: ReplicaDrive, job: Job, signal?: AbortSignal): Promise<Outcome> => {
  try {
    return job.kind === "download" ? await download(root, drive, job.entry, signal) : await exportFile(root, drive, job.entry, job);
  } catch (thrown) {
    if (signal?.aborted) throw thrown;
    const error = asAppError(thrown);
    // A file deleted between the listing and the download: the next changes read removes its entry.
    const message = error?.message ?? String(thrown);
    return { entry: failed(job.entry, "pending", `fetching it failed: ${message}`), retry: true, error: `${job.entry.path}: ${message}` };
  }
};

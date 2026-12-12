import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { isFormat } from "./workerData.js";

/**
 * The builder's side of a public server's data on Workers (workerData.ts):
 * the object a scheduled job uploads to the bucket, and the pointer that
 * says what it is. The job fills the pointer's `key` when it uploads the
 * object into the idle slot, checks it, then writes the pointer last.
 */

export type DataObjectInput = {
  /** The folder the files are written to. */
  readonly dir: string;
  /** The server's name: the file is `<server>.<ext>.gz`, and `format` starts `<server>/`. */
  readonly server: string;
  /** `<server>/<n>`: the version of the data's layout, which a reader refuses when it does not know it. */
  readonly format: string;
  /** The data's file extension, without the dot (`bin`, `json`, `csv`). */
  readonly ext: string;
  /** The data, uncompressed. */
  readonly bytes: Uint8Array;
  /** What it was built from: URLs, etags, versions. */
  readonly source: Readonly<Record<string, unknown>>;
  /** When it was built (default now); a builder that wants the same pointer twice passes it. */
  readonly builtAt?: Date;
};

export type WrittenData = {
  readonly objectPath: string;
  readonly pointerPath: string;
  /** SHA-256 of the gzip file, the pointer's `sha256`. */
  readonly sha256: string;
  /** The uncompressed length, the pointer's `bytes`. */
  readonly bytes: number;
  /** The gzip file's length. */
  readonly storedBytes: number;
};

/** The same bytes give the same gzip with the same Node and zlib: level 9, no mtime, and the header's OS byte fixed (zlib writes the platform's). A different zlib may compress differently, so a build's identity is the sha256 it records, not a rebuild's. */
export const gzipDeterministic = (bytes: Uint8Array): Uint8Array => {
  const out = new Uint8Array(gzipSync(bytes, { level: 9 }));
  out.fill(0, 4, 8);
  out[9] = 3;
  return out;
};

/**
 * Gzips the data (level 9, the same bytes for the same Node and zlib) into `<dir>/<server>.<ext>.gz` and
 * writes `<dir>/pointer.json` beside it: format, built_at, bytes (the
 * uncompressed length), sha256 (of the gzip file) and source, no key.
 */
export const writeDataObject = ({ dir, server, format, ext, bytes, source, builtAt = new Date() }: DataObjectInput): WrittenData => {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(server)) throw new Error(`writeDataObject: "${server}" is not a server name`);
  if (!isFormat(format) || !format.startsWith(`${server}/`)) throw new Error(`writeDataObject: format "${format}" is not ${server}/<n>`);
  if (!/^[a-z0-9]+$/.test(ext)) throw new Error(`writeDataObject: "${ext}" is not a file extension`);
  if (Number.isNaN(builtAt.getTime())) throw new Error("writeDataObject: builtAt is not a date");
  const gzip = gzipDeterministic(bytes);
  const sha256 = createHash("sha256").update(gzip).digest("hex");
  mkdirSync(dir, { recursive: true });
  const objectPath = join(dir, `${server}.${ext}.gz`);
  const pointerPath = join(dir, "pointer.json");
  writeFileSync(objectPath, gzip);
  writeFileSync(pointerPath, `${JSON.stringify({ format, built_at: builtAt.toISOString(), bytes: bytes.length, sha256, source }, null, 2)}\n`);
  return { objectPath, pointerPath, sha256, bytes: bytes.length, storedBytes: gzip.length };
};

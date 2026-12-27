import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import type { PackCatalog, PackEntry } from "./dataPack.js";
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

/** What both writers check before they write anything. */
const checkInput = (writer: string, { server, format, ext, builtAt }: { readonly server: string; readonly format: string; readonly ext: string; readonly builtAt: Date }): void => {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(server)) throw new Error(`${writer}: "${server}" is not a server name`);
  if (!isFormat(format) || !format.startsWith(`${server}/`)) throw new Error(`${writer}: format "${format}" is not ${server}/<n>`);
  if (!/^[a-z0-9]+$/.test(ext)) throw new Error(`${writer}: "${ext}" is not a file extension`);
  if (Number.isNaN(builtAt.getTime())) throw new Error(`${writer}: builtAt is not a date`);
};

type Stored = Pick<DataObjectInput, "dir" | "server" | "format" | "ext" | "source"> & { readonly builtAt: Date; readonly stored: Uint8Array; readonly bytes: number };

/** The stored object and `pointer.json` beside it: format, built_at, bytes (the uncompressed length), sha256 (of the stored file) and source, no key. */
const writeStored = ({ dir, server, format, ext, source, builtAt, stored, bytes }: Stored): WrittenData => {
  const sha256 = createHash("sha256").update(stored).digest("hex");
  mkdirSync(dir, { recursive: true });
  const objectPath = join(dir, `${server}.${ext}.gz`);
  const pointerPath = join(dir, "pointer.json");
  writeFileSync(objectPath, stored);
  writeFileSync(pointerPath, `${JSON.stringify({ format, built_at: builtAt.toISOString(), bytes, sha256, source }, null, 2)}\n`);
  return { objectPath, pointerPath, sha256, bytes, storedBytes: stored.length };
};

/**
 * Gzips the data (level 9, the same bytes for the same Node and zlib) into `<dir>/<server>.<ext>.gz` and
 * writes `<dir>/pointer.json` beside it.
 */
export const writeDataObject = ({ dir, server, format, ext, bytes, source, builtAt = new Date() }: DataObjectInput): WrittenData => {
  checkInput("writeDataObject", { server, format, ext, builtAt });
  return writeStored({ dir, server, format, ext, source, builtAt, stored: gzipDeterministic(bytes), bytes: bytes.length });
};

/** One part of a pack: its name, its uncompressed bytes, and what a reader wants to know of it before it reads it. */
export type PackPart = { readonly name: string; readonly bytes: Uint8Array; readonly about?: unknown };

export type DataPackInput = Omit<DataObjectInput, "bytes"> & { readonly parts: readonly PackPart[] };

/**
 * Writes a data pack (dataPack.ts): each part gzipped by itself, one after the
 * other, then the catalog that says where each stands, in `<dir>/<server>.<ext>.gz`.
 * The whole is a valid gzip file. `pointer.json` is as writeDataObject writes it,
 * its `bytes` the length of everything decompressed, with the catalog's own place
 * added to `source` as `catalog`.
 */
export const writeDataPack = ({ dir, server, format, ext, parts, source, builtAt = new Date() }: DataPackInput): WrittenData => {
  checkInput("writeDataPack", { server, format, ext, builtAt });
  if (parts.length === 0) throw new Error("writeDataPack: a pack has at least one part");
  if ("catalog" in source) throw new Error("writeDataPack: source.catalog is the pack's own");
  const members: Uint8Array[] = [];
  let offset = 0;
  let bytes = 0;
  const add = (raw: Uint8Array): { readonly offset: number; readonly length: number; readonly bytes: number } => {
    const member = gzipDeterministic(raw);
    const entry = { offset, length: member.length, bytes: raw.length };
    members.push(member);
    offset += member.length;
    bytes += raw.length;
    return entry;
  };
  const entries = new Map<string, PackEntry>();
  for (const part of parts) {
    if (part.name === "" || entries.has(part.name)) throw new Error(`writeDataPack: part "${part.name}" has no name of its own`);
    entries.set(part.name, { ...add(part.bytes), ...(part.about === undefined ? {} : { about: part.about }) });
  }
  const catalog = add(new TextEncoder().encode(JSON.stringify({ parts: Object.fromEntries(entries) } satisfies PackCatalog)));
  return writeStored({ dir, server, format, ext, source: { ...source, catalog }, builtAt, stored: Buffer.concat(members), bytes });
};

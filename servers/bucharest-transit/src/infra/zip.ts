import { crc32, inflateRawSync } from "node:zlib";

import { drift, fail } from "../domain/errors.js";

/**
 * The files in a ZIP, read with node:zlib and nothing else, each inflated
 * only when asked for. A GTFS feed is a plain ZIP of CSV files, stored or
 * deflated, no encryption; the Bucharest one is under 10 MB packed and 80 MB
 * unpacked, far from ZIP64's limits. Every entry's CRC is checked: a cached
 * archive can be damaged on disk, not just in transit.
 */
export type Zip = { readonly names: readonly string[]; readonly read: (name: string) => Buffer | undefined };

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

const corrupt = (why: string): never => fail(drift(`the feed is not a readable ZIP: ${why}`));

/** The end-of-central-directory record: within the last 64 KiB plus its own 22 bytes (the comment's maximum). */
const endOfDirectory = (zip: Buffer): number => {
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at -= 1) {
    if (zip.readUInt32LE(at) === END_OF_DIRECTORY) return at;
  }
  return corrupt("no end-of-central-directory record");
};

type Entry = { readonly method: number; readonly crc: number; readonly packed: number; readonly size: number; readonly local: number };

export const openZip = (zip: Buffer): Zip => {
  if (zip.length < 22) return corrupt(`${zip.length} bytes`);
  const end = endOfDirectory(zip);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries = new Map<string, Entry>();
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== DIRECTORY_ENTRY) return corrupt(`directory entry ${i} is missing`);
    const flags = zip.readUInt16LE(at + 8);
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString(flags & 0x800 ? "utf8" : "latin1");
    if (flags & 0x1) return corrupt(`${name} is encrypted`);
    entries.set(name.replace(/^.*\//, ""), {
      method: zip.readUInt16LE(at + 10),
      crc: zip.readUInt32LE(at + 16),
      packed: zip.readUInt32LE(at + 20),
      size: zip.readUInt32LE(at + 24),
      local: zip.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  const read = (name: string): Buffer | undefined => {
    const entry = entries.get(name);
    if (entry === undefined) return undefined;
    const { local } = entry;
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== LOCAL_HEADER) return corrupt(`${name} has no local header`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + entry.packed);
    const data = ((): Buffer => {
      if (entry.method === STORED) return body;
      if (entry.method !== DEFLATED) return corrupt(`${name} uses compression method ${entry.method}`);
      try {
        return inflateRawSync(body);
      } catch (cause) {
        return corrupt(`${name} does not inflate: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    })();
    if (data.length !== entry.size || crc32(data) !== entry.crc) return corrupt(`${name} fails its checksum`);
    return data;
  };
  return { names: [...entries.keys()], read };
};

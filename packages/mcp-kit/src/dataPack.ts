import { type DataBucket, type DataObject, type DataPointer, gunzipInto } from "./workerData.js";

/**
 * A data pack: one object in the bucket that a Worker reads a part of at a
 * time (docs/configuration.md, A public server on Cloudflare Workers). For
 * data that does not fit in an isolate whole, and whose answers each need a
 * small piece of it.
 *
 * The object is a run of gzip members, one per part, so it is still one valid
 * gzip file and is uploaded and checked as any other data object. Its last
 * member is the catalog, JSON that says where each part stands; the pointer's
 * `source.catalog` says where the catalog stands. Opening a pack reads only the
 * catalog, and `read` asks the bucket for one part's byte range.
 *
 * Offsets are only right for the object they were written for, and a slot is
 * written again two builds later, while an isolate that slept that long still
 * holds the old catalog. So every read compares the object's etag and size with
 * the ones the catalog came from, and fails with PackReplacedError when they
 * differ: the caller reads the pointer again (Follower.renew) and asks the new
 * pack. A range the bucket refuses, or ends early, is checked the same way.
 *
 * Nothing here names a Node module: it runs in the Worker's bundle. The
 * builder's side is writeDataPack (dataObject.ts).
 */

/** Where a part stands in the stored object, its length there and once decompressed, and what its writer noted about it. */
export type PackEntry = { readonly offset: number; readonly length: number; readonly bytes: number; readonly about?: unknown };

/** What the catalog member holds. */
export type PackCatalog = { readonly parts: Readonly<Record<string, PackEntry>> };

/** The object is no longer the one the catalog describes: read the pointer again. */
export class PackReplacedError extends Error {
  override readonly name = "PackReplacedError";
}

export type DataPack = {
  readonly pointer: DataPointer;
  /** The parts by name. */
  readonly parts: ReadonlyMap<string, PackEntry>;
  /** One part's bytes, decompressed. Fails for a name the catalog does not have, with PackReplacedError when the object was replaced. */
  readonly read: (name: string) => Promise<Uint8Array>;
};

const isSize = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const entryOf = (value: unknown, what: string): PackEntry => {
  const entry = value as Partial<PackEntry> | null | undefined;
  if (typeof entry !== "object" || entry === null || !isSize(entry.offset) || !isSize(entry.length) || entry.length === 0 || !isSize(entry.bytes)) throw new Error(`${what} does not say where it stands (offset, length, bytes)`);
  return entry as PackEntry;
};

/** Opens the pack a pointer names: reads its catalog, and nothing else of it. */
export const openDataPack = async (bucket: DataBucket, pointer: DataPointer): Promise<DataPack> => {
  const { key } = pointer;
  if (key === undefined) throw new Error("the pointer names no object");
  const at = entryOf(pointer.source["catalog"], `the pointer's source.catalog for ${key}`);

  /**
   * Whether the object is no longer the one the catalog was read from (`etag`, `size`): gone, or another. Asked when a
   * range read failed or came back short, since a shorter object put in its place makes R2 refuse the range ("The
   * requested range is not satisfiable") or end it early, before any etag is there to compare. Undefined when the
   * bucket cannot say either.
   */
  const replaced = async (etag: string, size: number): Promise<boolean | undefined> => {
    try {
      const probe = await bucket.get(key, { range: { offset: 0, length: 1 } });
      if (probe === null) return true;
      await probe.body.cancel().catch(() => undefined);
      return probe.etag !== etag || probe.size !== size;
    } catch {
      return undefined;
    }
  };

  const fetchRange = async (entry: PackEntry, from: { readonly etag: string; readonly size: number } | undefined, what: string): Promise<{ readonly bytes: Uint8Array; readonly etag: string; readonly size: number }> => {
    const gone = (why: string): PackReplacedError => new PackReplacedError(`${key} ${why}`);
    let object: DataObject | null;
    try {
      object = await bucket.get(key, { range: { offset: entry.offset, length: entry.length } });
    } catch (error: unknown) {
      if (from !== undefined && (await replaced(from.etag, from.size)) === true) throw gone("was replaced since its catalog was read");
      throw error;
    }
    if (object === null) throw from === undefined ? new Error(`${key} is not in the bucket`) : gone("is no longer in the bucket");
    if (from !== undefined && (object.etag !== from.etag || object.size !== from.size)) {
      await object.body.cancel().catch(() => undefined);
      throw gone("was replaced since its catalog was read");
    }
    if (object.size < entry.offset + entry.length) {
      await object.body.cancel().catch(() => undefined);
      throw new Error(`${what} of ${key} stands past its end: the object has ${object.size} bytes`);
    }
    try {
      return { bytes: await gunzipInto(object.body, entry.bytes), etag: object.etag, size: object.size };
    } catch (error: unknown) {
      // A range that ended early is the object replaced under the read as often as a damaged one.
      if (from !== undefined && (await replaced(from.etag, from.size)) === true) throw gone("was replaced while a part of it was read");
      throw new Error(`${what} of ${key} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const opened = await fetchRange(at, undefined, "the catalog");
  const catalog = JSON.parse(new TextDecoder().decode(opened.bytes)) as Partial<PackCatalog> | null;
  if (typeof catalog?.parts !== "object" || catalog.parts === null) throw new Error(`the catalog of ${key} lists no parts`);
  const parts = new Map(Object.entries(catalog.parts).map(([name, value]) => [name, entryOf(value, `part "${name}" of ${key}`)]));
  return {
    pointer,
    parts,
    read: async (name) => {
      const entry = parts.get(name);
      if (entry === undefined) throw new Error(`${key} has no part "${name}"`);
      return (await fetchRange(entry, opened, `part "${name}"`)).bytes;
    },
  };
};

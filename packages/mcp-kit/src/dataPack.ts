import { type DataBucket, type DataPointer, gunzipInto } from "./workerData.js";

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
 * holds the old catalog. So every read compares the object's etag with the one
 * the catalog came from, and fails with PackReplacedError when they differ: the
 * caller reads the pointer again (Follower.renew) and asks the new pack.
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

  const fetchRange = async (entry: PackEntry, etag: string | undefined, what: string): Promise<{ readonly bytes: Uint8Array; readonly etag: string }> => {
    const object = await bucket.get(key, { range: { offset: entry.offset, length: entry.length } });
    if (object === null) throw etag === undefined ? new Error(`${key} is not in the bucket`) : new PackReplacedError(`${key} is no longer in the bucket`);
    if (etag !== undefined && object.etag !== etag) {
      await object.body.cancel().catch(() => undefined);
      throw new PackReplacedError(`${key} was replaced since its catalog was read`);
    }
    try {
      return { bytes: await gunzipInto(object.body, entry.bytes), etag: object.etag };
    } catch (error: unknown) {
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
      return (await fetchRange(entry, opened.etag, `part "${name}"`)).bytes;
    },
  };
};

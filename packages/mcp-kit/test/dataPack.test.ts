/** A pack as the builder writes it and as a Worker reads it: a part at a time, and never from an object that is not the catalog's. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { writeDataPack } from "../src/index.js";
import { type DataBucket, type DataRange, followPointer, openDataPack, PackReplacedError, parsePointer } from "../src/worker.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const said = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const written = (parts: Readonly<Record<string, string>>, builtAt = "2026-12-01T03:00:00Z") => {
  const dir = mkdtempSync(join(tmpdir(), "data-pack-"));
  dirs.push(dir);
  const result = writeDataPack({ dir, server: "demo", format: "demo/1", ext: "pack", source: { revision: "abc" }, builtAt: new Date(builtAt), parts: Object.entries(parts).map(([name, value]) => ({ name, bytes: text(value), about: { chars: value.length } })) });
  const pointer = JSON.parse(readFileSync(result.pointerPath, "utf8")) as Record<string, unknown>;
  return { result, stored: new Uint8Array(readFileSync(result.objectPath)), pointer: JSON.stringify({ ...pointer, key: "demo/blue.pack.gz" }) };
};

/** A bucket that answers ranges as R2 does, and notes what was asked. */
const bucketWith = (objects: Map<string, Uint8Array>) => {
  const asked: { readonly key: string; readonly range: DataRange | undefined }[] = [];
  const bucket: DataBucket = {
    get: async (key, options) => {
      asked.push({ key, range: options?.range });
      const bytes = objects.get(key);
      if (bytes === undefined) return null;
      const range = options?.range;
      const body = range === undefined ? bytes : bytes.slice(range.offset, range.offset + range.length);
      return { body: new Blob([body as Uint8Array<ArrayBuffer>]).stream(), size: bytes.length, etag: `${bytes.length}-${bytes.reduce((sum, b) => (sum * 31 + b) >>> 0, 7)}` };
    },
  };
  return { bucket, asked };
};

describe("writeDataPack", () => {
  it("is one gzip file whose members are the parts and the catalog, and whose pointer says where the catalog is", () => {
    const { result, stored, pointer } = written({ one: "first", two: "al doilea, cu ș și ț" });
    const whole = said(gunzipSync(stored));
    expect(whole.startsWith("firstal doilea, cu ș și ț")).toBe(true);
    expect(Buffer.byteLength(whole)).toBe(result.bytes);
    const parsed = parsePointer(pointer);
    const catalog = parsed.source["catalog"] as { offset: number; length: number };
    expect(parsed).toMatchObject({ bytes: result.bytes, sha256: result.sha256, source: { revision: "abc" } });
    expect(catalog.offset + catalog.length).toBe(stored.length);
  });

  it("refuses no parts, a part named twice, and a source that already has a catalog", () => {
    const input = { dir: "/nowhere", server: "demo", format: "demo/1", ext: "pack", source: {}, parts: [{ name: "a", bytes: text("a") }] };
    expect(() => writeDataPack({ ...input, parts: [] })).toThrow("at least one part");
    expect(() => writeDataPack({ ...input, parts: [...input.parts, ...input.parts] })).toThrow('part "a"');
    expect(() => writeDataPack({ ...input, source: { catalog: 1 } })).toThrow("source.catalog");
  });
});

describe("openDataPack", () => {
  it("reads the catalog alone, then only the range of the part asked for", async () => {
    const { stored, pointer } = written({ one: "first", two: "second" });
    const { bucket, asked } = bucketWith(new Map([["demo/blue.pack.gz", stored]]));
    const pack = await openDataPack(bucket, parsePointer(pointer));
    expect(asked).toHaveLength(1);
    expect([...pack.parts.keys()]).toEqual(["one", "two"]);
    expect(pack.parts.get("two")?.about).toEqual({ chars: 6 });
    expect(said(await pack.read("two"))).toBe("second");
    expect(asked[1]?.range).toEqual({ offset: pack.parts.get("two")?.offset, length: pack.parts.get("two")?.length });
    await expect(pack.read("three")).rejects.toThrow('has no part "three"');
  });

  it("refuses a pointer that names no catalog, and an object that is not there", async () => {
    const { pointer } = written({ one: "first" });
    const { bucket } = bucketWith(new Map());
    await expect(openDataPack(bucket, parsePointer(pointer))).rejects.toThrow("is not in the bucket");
    const bare = JSON.parse(pointer) as { source: Record<string, unknown> };
    await expect(openDataPack(bucket, parsePointer(JSON.stringify({ ...bare, source: {} })))).rejects.toThrow("source.catalog");
  });

  it("never reads a part out of an object that replaced the catalog's, and the follower's renew finds the new one", async () => {
    const first = written({ one: "first", two: "second" });
    const next = written({ one: "FIRST", two: "SECOND" }, "2026-12-02T03:00:00Z");
    const objects = new Map([["demo/blue.pack.gz", first.stored], ["demo/current.json", text(first.pointer)]]);
    const { bucket } = bucketWith(objects);
    const follower = followPointer({ server: "demo", formats: ["demo/1"], load: openDataPack });
    follower.bind(bucket);
    const { value: held } = await follower.current();
    expect(said(await held.read("one"))).toBe("first");
    objects.set("demo/blue.pack.gz", next.stored);
    objects.set("demo/current.json", text(next.pointer));
    await expect(held.read("one")).rejects.toBeInstanceOf(PackReplacedError);
    // Within the ttl `current` still answers the old pack; `renew` does not wait for it to pass.
    expect((await follower.current()).value).toBe(held);
    expect(said(await (await follower.renew()).value.read("one"))).toBe("FIRST");
    objects.delete("demo/blue.pack.gz");
    await expect((await follower.current()).value.read("one")).rejects.toBeInstanceOf(PackReplacedError);
  });

  it("finds out a shorter object put in the catalog's place when the bucket refuses the range or ends it early, as R2 does", async () => {
    const first = written({ one: "first", two: "a second part long enough to stand past the end of the object that replaces it" });
    const next = written({ one: "x" }, "2026-12-02T03:00:00Z");
    const objects = new Map([["demo/blue.pack.gz", first.stored]]);
    const { bucket } = bucketWith(objects);
    // R2 refuses a range that starts at or past the end, and gives what there is of one that ends past it.
    const r2: DataBucket = {
      get: async (key, options) => {
        const size = objects.get(key)?.length ?? 0;
        if (options?.range !== undefined && options.range.offset >= size) throw new Error("get: The requested range is not satisfiable (10039)");
        return bucket.get(key, options);
      },
    };
    const pack = await openDataPack(r2, parsePointer(first.pointer));
    objects.set("demo/blue.pack.gz", next.stored);
    await expect(pack.read("two")).rejects.toBeInstanceOf(PackReplacedError);
    await expect(pack.read("one")).rejects.toBeInstanceOf(PackReplacedError);
  });

  it("passes on a failed read of an object that was not replaced, and takes another size for another object", async () => {
    const { stored, pointer } = written({ one: "first", two: "second" });
    const objects = new Map([["demo/blue.pack.gz", stored]]);
    const { bucket } = bucketWith(objects);
    let failing = false;
    const flaky: DataBucket = { get: async (key, options) => (failing && options?.range?.offset !== 0 ? Promise.reject(new Error("network down")) : bucket.get(key, options)) };
    const pack = await openDataPack(flaky, parsePointer(pointer));
    failing = true;
    await expect(pack.read("two")).rejects.toThrow("network down");
    failing = false;
    expect(said(await pack.read("two"))).toBe("second");
    // An object of another size is another object, whatever its etag says.
    let size: number | undefined;
    const cut = await openDataPack({ get: async (key, options) => { const object = await bucket.get(key, options); return object === null ? null : { ...object, etag: "same", size: size ?? object.size }; } }, parsePointer(pointer));
    size = 10;
    await expect(cut.read("two")).rejects.toThrow(PackReplacedError);
  });

  it("fails on a damaged part instead of answering it", async () => {
    const { stored, pointer } = written({ one: "first part, long enough to have a middle", two: "second" });
    const objects = new Map([["demo/blue.pack.gz", stored]]);
    const { bucket } = bucketWith(objects);
    const parsed = parsePointer(pointer);
    const pack = await openDataPack({ get: async (key, options) => { const object = await bucket.get(key, options); return object === null ? null : { ...object, etag: "same" }; } }, parsed);
    const damaged = stored.slice();
    damaged[20] = (damaged[20] ?? 0) ^ 0xff;
    objects.set("demo/blue.pack.gz", damaged);
    await expect(pack.read("one")).rejects.toThrow('part "one"');
  });
});

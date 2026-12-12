/** The data builder: a plain download, and the conditional one that writes nothing when the feed is the one already live. */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { buildData } from "../scripts/build.js";
import { decodeIndex } from "../src/infra/snapshot.js";
import { fixtureZip } from "./fixture.js";

const URL_OF_FEED = "https://feeds.example.com/city.zip";

const publisher = (etag: string): { fetch: typeof fetch; asked: Record<string, string>[] } => {
  const asked: Record<string, string>[] = [];
  const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    asked.push(headers);
    if (headers["if-none-match"] === etag) return new Response(null, { status: 304, headers: { etag } });
    return new Response(new Uint8Array(fixtureZip()), { status: 200, headers: { etag, "last-modified": "Wed, 04 Nov 2026 15:06:37 GMT" } });
  }) as typeof fetch;
  return { fetch: fake, asked };
};

const out = (): string => join(mkdtempSync(join(tmpdir(), "bt-out-")), "data");

describe("buildData", () => {
  it("downloads, indexes and writes the object and a pointer without a key", async () => {
    const { fetch } = publisher('"v1"');
    const dir = out();
    const result = await buildData({ out: dir, url: URL_OF_FEED, fetch });
    expect(result.built).toBe(true);
    const pointer = JSON.parse(readFileSync(join(dir, "pointer.json"), "utf8"));
    expect(pointer).toMatchObject({ format: "bucharest-transit/1", source: { url: URL_OF_FEED, etag: '"v1"', last_modified: "Wed, 04 Nov 2026 15:06:37 GMT", feed_version: "9.9.9-test", calendar_end: "2027-01-31" } });
    expect(pointer.key).toBeUndefined();
    const raw = gunzipSync(readFileSync(join(dir, "bucharest-transit.snapshot.gz")));
    expect(raw.length).toBe(pointer.bytes);
    expect(decodeIndex(new Uint8Array(raw)).feed.info.version).toBe("9.9.9-test");
  });

  it("says unchanged and writes nothing when the publisher answers 304", async () => {
    const first = publisher('"v1"');
    const built = out();
    await buildData({ out: built, url: URL_OF_FEED, fetch: first.fetch });
    const current = readFileSync(join(built, "pointer.json"), "utf8");
    const again = publisher('"v1"');
    const dir = out();
    const result = await buildData({ out: dir, current, fetch: again.fetch });
    expect(result.built).toBe(false);
    expect(result.summary).toMatch(/unchanged: .*9\.9\.9-test/);
    expect(again.asked[0]).toMatchObject({ "if-none-match": '"v1"', "if-modified-since": "Wed, 04 Nov 2026 15:06:37 GMT" });
    expect(existsSync(dir)).toBe(false);
  });

  it("treats a 200 with the same ETag as unchanged, and builds when the ETag is new", async () => {
    const first = publisher('"v1"');
    const built = out();
    await buildData({ out: built, url: URL_OF_FEED, fetch: first.fetch });
    const current = readFileSync(join(built, "pointer.json"), "utf8");
    const ignoring = (async () => new Response(new Uint8Array(fixtureZip()), { status: 200, headers: { etag: '"v1"' } })) as typeof fetch;
    const dir = out();
    expect((await buildData({ out: dir, current, fetch: ignoring })).built).toBe(false);
    expect(existsSync(dir)).toBe(false);
    const newer = publisher('"v2"');
    const result = await buildData({ out: dir, current, fetch: newer.fetch });
    expect(result.built).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "pointer.json"), "utf8")).source.etag).toBe('"v2"');
  });

  it("builds over a current pointer of another format, and refuses a failed download", async () => {
    const { fetch } = publisher('"v1"');
    expect((await buildData({ out: out(), url: URL_OF_FEED, fetch, current: JSON.stringify({ format: "bucharest-transit/0", source: { etag: '"v1"' } }) })).built).toBe(true);
    const down = (async () => new Response("no", { status: 503 })) as typeof fetch;
    await expect(buildData({ out: out(), url: URL_OF_FEED, fetch: down })).rejects.toThrow(/503/);
  });
});

/**
 * The index as a snapshot: it decodes to the structures it was built from,
 * and the use cases answer the same from the decoded copy as from the one
 * built out of the zip. No network.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { departures, line as lineOf, health } from "../src/app/usecases/timetable.js";
import { findStation, station } from "../src/app/usecases/places.js";
import { route } from "../src/app/usecases/route.js";
import type { Deps, Loaded } from "../src/app/ports.js";
import { buildDeps } from "../src/composition.js";
import { decodeIndex, encodeIndex, SNAPSHOT_FORMAT } from "../src/infra/snapshot.js";
import { makeSnapshotFeed } from "../src/infra/snapshotFeed.js";
import { fixtureZip } from "./fixture.js";

const MONDAY_8 = Date.parse("2026-12-07T08:00:00+02:00");

const built = async (): Promise<{ deps: Deps; loaded: Loaded }> => {
  const dir = mkdtempSync(join(tmpdir(), "bt-snap-"));
  const file = join(dir, "feed.zip");
  writeFileSync(file, fixtureZip());
  const deps = buildDeps({ env: { BUCHAREST_TRANSIT_FEED_FILE: file }, now: () => MONDAY_8, fetcher: (async () => new Response("no", { status: 404 })) as typeof fetch });
  return { deps, loaded: await deps.feed.loaded() };
};

/** The bytes as a Worker has them: copied into one fresh buffer, as `gunzipInto` would fill it. */
const arrived = (bytes: Uint8Array): Uint8Array => {
  const buffer = new ArrayBuffer(bytes.length);
  const out = new Uint8Array(buffer);
  out.set(bytes);
  return out;
};

describe("snapshot", () => {
  it("decodes to the structures it was built from", async () => {
    const { loaded } = await built();
    const decoded = decodeIndex(arrived(encodeIndex(loaded)));
    expect(decoded.feed).toStrictEqual(loaded.feed);
    expect(decoded.network).toStrictEqual(loaded.network);
    expect(decoded.places).toStrictEqual(loaded.places);
    expect(decoded.source).toStrictEqual(loaded.source);
    expect(decoded.network.feed).toBe(decoded.feed);
    expect(decoded.feed.fares.routeNetworks).toBeInstanceOf(Map);
    expect(decoded.feed.services[0]?.removed).toBeInstanceOf(Set);
  });

  it("makes views over the one buffer instead of copies", async () => {
    const { loaded } = await built();
    const bytes = arrived(encodeIndex(loaded));
    const { feed, network } = decodeIndex(bytes);
    for (const view of [feed.stopTimes.stop, feed.stopTimes.arrival, feed.stopTimes.departure, feed.stopTimes.sequence, network.boardable, network.stationOf, network.metro, network.patterns[0]?.stops, network.patterns[0]?.trips]) {
      expect(view?.buffer).toBe(bytes.buffer);
      expect((view?.byteOffset ?? 0) % 4).toBe(0);
    }
    expect(feed.stopTimes.stop.length).toBeGreaterThan(0);
  });

  it("keeps an undefined an undefined, and a source without an ETag", async () => {
    const { loaded } = await built();
    const withHoles = { ...loaded, source: { ...loaded.source, etag: undefined, lastModified: "Wed, 04 Nov 2026 15:06:37 GMT" } };
    const decoded = decodeIndex(arrived(encodeIndex(withHoles)));
    expect(decoded.source).toStrictEqual(withHoles.source);
    expect("etag" in decoded.source && decoded.source.etag === undefined).toBe(true);
  });

  it("answers route, departures, station, line, find_station and health as the zip does", async () => {
    const { deps, loaded } = await built();
    const decoded = decodeIndex(arrived(encodeIndex(loaded)));
    const snapDeps: Deps = { ...deps, feed: makeSnapshotFeed(async () => ({ value: decoded })) };
    const asks: readonly ((d: Deps) => Promise<unknown>)[] = [
      (d) => route(d, { from: "Alfa", to: "Est", modes: "all", max_transfers: 3, limit: 3 }),
      (d) => route(d, { from: "Alfa", to: "Sud", modes: "metro", max_transfers: 3, limit: 2 }),
      (d) => route(d, { from: "stop:L1", to: "Sud", depart_at: "07:55", modes: "all", max_transfers: 3, limit: 1 }),
      (d) => route(d, { from: "Alfa", to: "Est", depart_at: "23:59", modes: "metro", max_transfers: 3, limit: 1 }),
      (d) => departures(d, { station: "Centru", time: "08:00", window_minutes: 10, limit: 20 }),
      (d) => departures(d, { station: "stop:L1", time: "08:00", window_minutes: 30, limit: 20 }),
      (d) => station(d, { station: "Centru" }),
      (d) => lineOf(d, { line: "m9" }),
      (d) => lineOf(d, { line: "300" }),
      (d) => findStation(d, { query: "centru", limit: 5 }),
      (d) => findStation(d, { query: "45.0102,25.0003", limit: 3 }),
      (d) => health(d),
    ];
    for (const ask of asks) {
      const fromZip = JSON.parse(JSON.stringify(await ask(deps)));
      expect(fromZip).toBeTruthy();
      expect(JSON.parse(JSON.stringify(await ask(snapDeps)))).toStrictEqual(fromZip);
    }
  });

  it("refuses a format it does not know, naming both", async () => {
    const { loaded } = await built();
    const bytes = encodeIndex(loaded);
    const text = new TextDecoder().decode(bytes.subarray(16, 16 + 80));
    expect(text).toContain(`"format":"${SNAPSHOT_FORMAT}"`);
    const other = arrived(bytes);
    // Same length, other number: the JSON section starts {"format":"bucharest-transit/1".
    const at = 16 + text.indexOf("/1") + 1;
    other[at] = "2".charCodeAt(0);
    expect(() => decodeIndex(other)).toThrow(/format "bucharest-transit\/2".*reads "bucharest-transit\/1"/);
    expect(() => decodeIndex(new Uint8Array(40))).toThrow(/not a bucharest-transit\/1 snapshot/);
    expect(() => decodeIndex(bytes.subarray(0, 100))).toThrow(/truncated/);
  });
});

describe("makeSnapshotFeed", () => {
  it("answers from the follower, says when the snapshot is stale, and peeks without reading", async () => {
    const { loaded } = await built();
    const value = decodeIndex(arrived(encodeIndex(loaded)));
    let reads = 0;
    let stale: string | undefined;
    const port = makeSnapshotFeed(async () => {
      reads += 1;
      return stale === undefined ? { value } : { value, stale };
    });
    expect(port.peek()).toBeUndefined();
    const first = await port.loaded();
    expect(first.stale).toBeUndefined();
    expect(first.feed).toBe(value.feed);
    expect(port.peek()).toBe(first);
    stale = "the newest snapshot could not be loaded";
    const second = await port.loaded();
    expect(second.stale).toBe(stale);
    expect(second.network).toBe(value.network);
    expect(reads).toBe(2);
    const watching = makeSnapshotFeed(async () => ({ value }), () => ({ value, stale: "held" }));
    expect(watching.peek()?.stale).toBe("held");
  });
});

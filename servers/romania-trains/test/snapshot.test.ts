/**
 * The prebuilt snapshot, on the same invented timetables as the server tests:
 * what comes out of decode is what went into encode, the use cases answer the
 * same from it, and a format it does not know is refused. No network.
 */
import { gunzipSync, gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import type { Deps, Loaded } from "../src/app/ports.js";
import { findStation, health, journeys, operators, stationBoard, train } from "../src/app/usecases/timetable.js";
import { buildDeps } from "../src/composition.js";
import { asAppError } from "../src/domain/errors.js";
import { type Followed, decodeSnapshot, encodeSnapshot, freshOf, makeSnapshotTimetables, SNAPSHOT_FORMAT } from "../src/infra/snapshot.js";

import { fake, NOW } from "./fixtures.js";

const read = async (): Promise<Loaded> => {
  const asked: string[] = [];
  const f = fake(asked);
  return buildDeps({ now: () => NOW, dataGov: { fetch: f, sleep: async () => undefined }, liveMap: { fetch: f, sleep: async () => undefined } }).timetables.loaded();
};

const answers = async (deps: Deps) => {
  const dep = { ...deps, now: () => NOW };
  return {
    health: await health(dep),
    operators: await operators(dep),
    find: await findStation(dep, { query: "stefanesti", limit: 10 }),
    board: await stationBoard(dep, { station: "Bravo", date: "2026-12-14", kind: "departures", from_time: "00:00", limit: 50, operator: undefined }),
    night: await stationBoard(dep, { station: "Stefanesti Vale", date: "2026-12-15", kind: "arrivals", from_time: "00:00", limit: 50, operator: undefined }),
    train: await train(dep, { number: "100", date: "2026-12-19" }),
    journeys: await journeys(dep, { from: "Alfa Nord", to: "Delta Est", date: "2026-12-14", after: "07:00", max_changes: 2, min_transfer_minutes: 5, limit: 5 }),
  };
};

const shell = (loaded: Loaded): Deps => ({ ...buildDeps({ now: () => NOW }), timetables: { loaded: async () => loaded, peek: () => loaded } });

describe("encoding", () => {
  it("round-trips the timetables, the skipped operators, the failures and the time of the read", async () => {
    const loaded = await read();
    const failing: Loaded = { ...loaded, failures: [{ operator: loaded.timetables[0]!.operator, resource: "a file", message: "an HTML page" }] };
    const decoded = decodeSnapshot(encodeSnapshot(failing));
    expect(decoded.timetables).toEqual(failing.timetables);
    expect(decoded.skipped).toEqual(failing.skipped);
    expect(decoded.failures).toEqual(failing.failures);
    expect(decoded.checkedAt).toBe(failing.checkedAt);
    expect(decoded.timetables.length).toBeGreaterThan(1);
    expect(decoded.skipped.length).toBe(1);
  });

  it("makes the use cases answer the same from a decoded snapshot as from the load it came from", async () => {
    const loaded = await read();
    const decoded = freshOf(decodeSnapshot(encodeSnapshot(loaded)));
    expect(await answers(shell(decoded))).toEqual(await answers(shell(loaded)));
    expect([...decoded.network.stations.values()]).toEqual([...loaded.network.stations.values()].map((s) => ({ ...s })));
  });

  it("keeps the odd spelling of a station name, so the network picks the name most trains give", async () => {
    const loaded = await read();
    const first = loaded.timetables[0]!;
    const stop = first.trains[0]!.stops[0]!;
    const odd = { ...loaded, timetables: [{ ...first, trains: [{ ...first.trains[0]!, stops: [{ ...stop, name: "Odd Spelling" }, ...first.trains[0]!.stops.slice(1)] }, ...first.trains.slice(1)] }, ...loaded.timetables.slice(1)] };
    const decoded = decodeSnapshot(encodeSnapshot(odd));
    expect(decoded.timetables[0]!.trains[0]!.stops[0]!.name).toBe("Odd Spelling");
    expect(decoded.timetables).toEqual(odd.timetables);
  });

  it("writes each operator and each station name once, and shares the decoded operator between its trains", async () => {
    const loaded = await read();
    const text = new TextDecoder().decode(encodeSnapshot(loaded));
    expect(text.startsWith(`{"format":"${SNAPSHOT_FORMAT}"`)).toBe(true);
    expect(text.split("https://data.gov.ro/dataset/op-one").length - 1).toBe(1);
    expect(text.split("Alfa Nord").length - 1).toBe(1);
    const decoded = decodeSnapshot(encodeSnapshot(loaded));
    const t = decoded.timetables[0]!;
    expect(t.trains.every((tr) => tr.operator === t.operator)).toBe(true);
    expect(gzipSync(encodeSnapshot(loaded)).length).toBeLessThan(encodeSnapshot(loaded).length);
    expect(gunzipSync(gzipSync(encodeSnapshot(loaded)))).toEqual(Buffer.from(encodeSnapshot(loaded)));
  });

  it("is the same bytes every time for the same load", async () => {
    const loaded = await read();
    expect(encodeSnapshot(loaded)).toEqual(encodeSnapshot(loaded));
  });
});

describe("decoding", () => {
  it("refuses a format it does not know, naming both", async () => {
    const bytes = new TextEncoder().encode(new TextDecoder().decode(encodeSnapshot(await read())).replace(SNAPSHOT_FORMAT, "romania-trains/2"));
    try {
      decodeSnapshot(bytes);
      expect.unreachable();
    } catch (thrown) {
      const error = asAppError(thrown);
      expect(error?.kind).toBe("drift");
      expect(error?.message).toContain("romania-trains/2");
      expect(error?.message).toContain(SNAPSHOT_FORMAT);
    }
  });

  it("refuses bytes that are not a snapshot", () => {
    expect(() => decodeSnapshot(new TextEncoder().encode("not a snapshot"))).toThrow();
    expect(() => decodeSnapshot(new TextEncoder().encode(`{"format":"${SNAPSHOT_FORMAT}","operators":`))).toThrow();
    expect(() => decodeSnapshot(new Uint8Array())).toThrow();
  });
});

describe("the Worker's timetable port", () => {
  it("answers with whatever the follower says is current, and says so when it is stale", async () => {
    const loaded = await read();
    const first = freshOf(decodeSnapshot(encodeSnapshot(loaded)));
    const second = { ...first, checkedAt: first.checkedAt + 1 };
    const states: Followed[] = [{ value: first }, { value: second }, { value: second, stale: "the new snapshot could not be read" }];
    let i = 0;
    const port = makeSnapshotTimetables(async () => states[i++] ?? states[2]!);
    expect(port.peek()).toBeUndefined();
    expect((await port.loaded()).checkedAt).toBe(first.checkedAt);
    expect(port.peek()?.stale).toBeUndefined();
    const next = await port.loaded();
    expect(next.checkedAt).toBe(second.checkedAt);
    expect(next.stale).toBeUndefined();
    const stale = await port.loaded();
    expect(stale.stale).toBe("the new snapshot could not be read");
    expect(stale.network).toBe(second.network);
    expect(port.peek()).toBe(stale);
    expect((await health({ ...buildDeps({ now: () => NOW }), timetables: port, now: () => NOW })).warning).toBe("the new snapshot could not be read");
  });

  it("passes a follower's failure on and keeps the last answer for peek", async () => {
    const first = freshOf(decodeSnapshot(encodeSnapshot(await read())));
    let fail = false;
    const port = makeSnapshotTimetables(async () => {
      if (fail) throw new Error("no snapshot");
      return { value: first };
    });
    await port.loaded();
    fail = true;
    await expect(port.loaded()).rejects.toThrow("no snapshot");
    expect(port.peek()?.checkedAt).toBe(first.checkedAt);
  });
});

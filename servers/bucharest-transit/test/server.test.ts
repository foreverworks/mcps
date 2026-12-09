/**
 * The server as a client sees it, through the kit's guard, against an
 * invented city (test/fixture.ts) and a fake publisher. No network.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkPolicy, connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";
import { describe, expect, it } from "vitest";

import { buildDeps } from "../src/composition.js";
import { fareOf } from "../src/domain/fares.js";
import { normalised } from "../src/domain/text.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { alertsMessage, fixtureZip, tripUpdatesMessage, zipOf, FIXTURE_FILES } from "./fixture.js";

/** Monday 2026-12-07, 08:00 in Bucharest. */
const MONDAY_8 = Date.parse("2026-12-07T08:00:00+02:00");

const feedFile = (bytes: Buffer = fixtureZip()): string => {
  const dir = mkdtempSync(join(tmpdir(), "bt-feed-"));
  const file = join(dir, "feed.zip");
  writeFileSync(file, bytes);
  return file;
};

const ALERTS = alertsMessage(
  [
    { id: "works-m9", route: "M9", start: Date.parse("2026-12-01T00:00:00Z") / 1000, end: Date.parse("2026-12-31T00:00:00Z") / 1000, ro: "Lucrări pe M9", en: "Works on M9", effect: 2, cause: 10 },
    { id: "lift-centru", stop: "ST_C", start: Date.parse("2026-12-06T00:00:00Z") / 1000, ro: "Lift oprit la Centru", en: "Lift out of order at Centru", effect: 11, cause: 3 },
    { id: "later", route: "300", start: Date.parse("2026-12-20T00:00:00Z") / 1000, ro: "Deviere 300", en: "Line 300 diverted", effect: 4, cause: 10 },
  ],
  Date.parse("2026-12-07T05:59:00Z") / 1000,
);

type Session = { readonly call: (name: string, args?: Record<string, unknown>) => Promise<any>; readonly asked: string[]; readonly client: Awaited<ReturnType<typeof connectInMemory>> };

/** POSIX seconds of a Bucharest wall-clock time on Monday 2026-12-07 (UTC+2). */
const at = (hhmm: string): number => Date.parse(`2026-12-07T${hhmm}:00+02:00`) / 1000;

/**
 * Live predictions on the invented city at 08:00 on Monday: the 07:50 M9
 * towards Est runs eight minutes late, the 08:00 one a minute early through
 * Centru and two minutes late into Est, and the 08:03 M8 towards Sud is
 * cancelled. Line 300 has no live data.
 */
const TRIP_UPDATES = tripUpdatesMessage(
  [
    { trip: "M9_LV_0_470", route: "M9", startDate: "20261207", stops: [{ stop: "A_T", sequence: 0, departure: { time: at("07:58") } }] },
    { trip: "M9_LV_0_480", route: "M9", startDate: "20261207", stops: [{ stop: "C1_T", sequence: 1, departure: { delay: -60 } }, { stop: "E_T", sequence: 2, arrival: { time: at("08:10") } }] },
    { trip: "M8_LV_0_483", route: "M8", startDate: "20261207", relationship: 3, stops: [] },
    { trip: "M8_LV_1_477", route: "M8", startDate: "20261207", stops: [{ stop: "S_R", sequence: 0, departure: { time: at("07:57") } }] },
    // The same trip on another service day must not be taken for today's.
    { trip: "M9_LV_1_475", route: "M9", startDate: "20261208", stops: [{ stop: "E_R", sequence: 0, departure: { time: at("08:15") } }] },
  ],
  at("07:59"),
);

const connected = async (options: { now?: number; clock?: () => number; env?: Record<string, string>; fetch?: typeof fetch; tripUpdates?: Buffer } = {}): Promise<Session> => {
  const asked: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    if (url.includes("serviceAlerts")) return new Response(new Uint8Array(ALERTS), { status: 200 });
    if (url.includes("tripUpdates") && options.tripUpdates !== undefined) return new Response(new Uint8Array(options.tripUpdates), { status: 200 });
    return new Response("not here", { status: 404 });
  }) as typeof fetch;
  const deps = buildDeps({ env: options.env ?? { BUCHAREST_TRANSIT_FEED_FILE: feedFile() }, now: options.clock ?? (() => options.now ?? MONDAY_8), fetcher: options.fetch ?? fakeFetch });
  const server = new McpServer({ name: "bucharest-transit", version: "test" });
  registerAll(guard(server, { service: "bucharest-transit", policy: POLICY, log: () => undefined }), deps);
  const client = await connectInMemory(server);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(result.content[0]?.text ?? "null");
  };
  return { call, asked, client };
};

describe("health", () => {
  it("names the feed, its window and the days left", async () => {
    const s = await connected();
    const h = await s.call("health");
    expect(h.ok).toBe(true);
    expect(h.feed).toMatchObject({ version: "9.9.9-test", valid_from: "2026-11-01", valid_to: "2027-01-31", days_left: 55, from_file: true });
    expect(h.warning).toBeUndefined();
    expect(h.operators).toEqual([
      { operator: "Metro Exemplu SA", lines: 2, trips: expect.any(Number) },
      { operator: "Transport Exemplu SA", lines: 2, trips: expect.any(Number) },
    ]);
    expect(h.attribution).toContain("Example Authority (authority)");
  });

  it("warns three weeks before the timetable ends, and says when it has ended", async () => {
    const soon = await connected({ now: Date.parse("2027-01-20T10:00:00+02:00") });
    expect((await soon.call("health")).warning).toMatch(/ends on 2027-01-31, in 11 days/);
    const over = await connected({ now: Date.parse("2027-02-02T10:00:00+02:00") });
    const h = await over.call("health");
    expect(h.ok).toBe(false);
    expect(h.warning).toMatch(/ended on 2027-01-31/);
  });
});

describe("find_station", () => {
  it("finds stations without diacritics, by part of a name, and through a misspelling", async () => {
    const s = await connected();
    const centru = await s.call("find_station", { query: "centru" });
    expect(centru.places.map((p: { id: string }) => p.id)).toEqual(["metro:ST_C", "metro:ST_C:1", "metro:ST_C:2"]);
    expect(centru.places[0]).toMatchObject({ name: "Centru", kind: "metro", lines: ["M8", "M9"], match: "exact" });
    const piata = await s.call("find_station", { query: "piata mare" });
    expect(piata.places[0]).toMatchObject({ id: "stop:P1", name: "Piața Mare", kind: "surface", lines: ["300"], street: "Bd. Exemplu; Str. Model" });
    const typo = await s.call("find_station", { query: "Centrru" });
    expect(typo.places[0]).toMatchObject({ name: "Centru", match: "spelling" });
    const near = await s.call("find_station", { query: "45.0102,25.0003", limit: 3 });
    expect(near.places[0].id).toBe("stop:P1");
    expect(near.places[0].metres_away).toBeLessThan(30);
  });

  it("lists two far-apart stops of one name apart", async () => {
    const s = await connected();
    const livada = await s.call("find_station", { query: "Livada", kind: "surface" });
    expect(livada.places.map((p: { id: string; street: string }) => `${p.id} ${p.street}`)).toEqual(["stop:L1 Str. Livezii", "stop:L2 Șos. Departe"]);
  });
});

describe("route", () => {
  it("takes one line straight through, with the fare and the exits", async () => {
    const s = await connected();
    const r = await s.call("route", { from: "Alfa", to: "Est", limit: 2 });
    const [first, second] = r.journeys;
    expect(first).toMatchObject({ departs: "2026-12-07T08:00", arrives: "2026-12-07T08:08", minutes: 8, transfers: 0 });
    expect(first.legs).toEqual([
      expect.objectContaining({ kind: "ride", line: "M9", mode: "metro", towards: "Est", from: "Alfa", from_platform: "1", to: "Est", stops: 2, via: ["Centru 1 (M9)"] }),
    ]);
    expect(first.fare).toMatchObject({ total: "4.00", currency: "RON", tickets: [{ product: "Metro ride", amount: "4.00", rides: [1], media: ["Card bancar", "Card Exemplu"] }], source: "fares v2 of TPBI GTFS feed 9.9.9-test" });
    expect(second.departs).toBe("2026-12-07T08:10");
  });

  it("changes lines inside a station with two halls, on one metro ticket", async () => {
    const s = await connected();
    const r = await s.call("route", { from: "Alfa", to: "Sud", modes: "metro", limit: 1 });
    const j = r.journeys[0];
    expect(j.transfers).toBe(1);
    expect(j.legs.map((l: { kind: string; line?: string; from?: string; to?: string; where?: string }) => (l.kind === "ride" ? `${l.line} ${l.from}>${l.to}` : `walk ${l.where}`))).toEqual([
      "M9 Alfa>Centru 1 (M9)",
      "walk inside the station",
      "M8 Centru 2 (M8)>Sud",
    ]);
    // 08:00 from Alfa, Centru 1 at 08:04, about 2.5 minutes to the other hall: the 08:06 M8 is missed, the 08:16 reaches Sud at 08:19.
    expect(j).toMatchObject({ departs: "2026-12-07T08:00", arrives: "2026-12-07T08:19" });
    expect(j.legs[1].minutes).toBe(3);
    expect(j.fare).toMatchObject({ total: "4.00", tickets: [{ rides: [1, 2] }] });
  });

  it("joins a bus and the metro on one integrated ticket, walking between them on the street", async () => {
    const s = await connected();
    const r = await s.call("route", { from: "stop:L1", to: "Sud", depart_at: "07:55", limit: 1 });
    const j = r.journeys[0];
    expect(j.legs.map((l: { kind: string; line?: string; where?: string }) => (l.kind === "ride" ? l.line : `walk ${l.where}`))).toEqual(["300", "walk on the street", "M8"]);
    expect(j.legs[0]).toMatchObject({ departs: "2026-12-07T08:00", arrives: "2026-12-07T08:12", from: "Livada", to: "Piața Mare" });
    expect(j.fare).toMatchObject({ total: "6.00", tickets: [{ product: "Integrated ride", rides: [1, 2], valid_minutes: 120, media: ["Card Exemplu"] }] });
    expect(j.exits).toBeUndefined();
  });

  it("gives the first ride its live departure and arrival beside the timetable's", async () => {
    const s = await connected({ tripUpdates: TRIP_UPDATES });
    const r = await s.call("route", { from: "Centru", to: "Est", depart_at: "08:01", modes: "metro", limit: 2 });
    const [first, second] = r.journeys;
    expect(first.legs[0]).toMatchObject({ line: "M9", departs: "2026-12-07T08:04", arrives: "2026-12-07T08:08", live: "predicted", predicted_departs: "2026-12-07T08:03", predicted_arrives: "2026-12-07T08:10", delay_minutes: -1 });
    expect(second.legs[0]).toMatchObject({ departs: "2026-12-07T08:14", live: "timetable only: the live feed has no prediction for this trip" });
    expect(r.times).toMatch(/GTFS-Realtime trip updates/);
    const cancelled = await s.call("route", { from: "Nord", to: "Sud", depart_at: "08:03", modes: "metro", limit: 1 });
    expect(cancelled.journeys[0].legs[0]).toMatchObject({ departs: "2026-12-07T08:03", live: expect.stringMatching(/^cancelled/) });
  });

  it("still plans when the live feed is down, and says the times are the timetable's", async () => {
    const down = (async (input: string | URL | Request) => {
      if (String(input).includes("tripUpdates")) throw new TypeError("fetch failed");
      return new Response("not here", { status: 404 });
    }) as typeof fetch;
    const s = await connected({ fetch: down });
    const r = await s.call("route", { from: "Alfa", to: "Est", limit: 1 });
    expect(r.journeys[0]).toMatchObject({ departs: "2026-12-07T08:00", arrives: "2026-12-07T08:08" });
    expect(r.journeys[0].legs[0].predicted_departs).toBeUndefined();
    expect(r.journeys[0].legs[0].live).toBeUndefined();
    expect(r.times).toMatch(/the live trip updates could not be read: fetch failed: every time here is the timetable's$/);
  });

  it("refuses a name that stands for places far apart, naming them", async () => {
    const s = await connected();
    const r = await s.call("route", { from: "Livada", to: "Sud" });
    expect(r.error.kind).toBe("input");
    expect(r.error.message).toContain("stop:L1");
    expect(r.error.message).toContain("stop:L2");
  });

  it("after the last train, gives the first one of the next morning", async () => {
    const s = await connected();
    const r = await s.call("route", { from: "Alfa", to: "Est", depart_at: "23:59", modes: "metro", limit: 1 });
    expect(r.journeys[0]).toMatchObject({ departs: "2026-12-08T05:00", arrives: "2026-12-08T05:08" });
    expect(r.note).toContain("first journeys of 2026-12-08");
  });

  it("arrives by a time, latest departure first", async () => {
    const s = await connected();
    const r = await s.call("route", { from: "Alfa", to: "Est", arrive_by: "09:00", limit: 2 });
    expect(r.journeys.map((j: { departs: string; arrives: string }) => `${j.departs.slice(11)}-${j.arrives.slice(11)}`)).toEqual(["08:50-08:58", "08:40-08:48"]);
  });

  it("knows a weekend timetable from a weekday one", async () => {
    const s = await connected();
    const r = await s.call("route", { from: "Alfa", to: "Est", date: "2026-12-12", depart_at: "08:01", modes: "metro", limit: 1 });
    expect(r.journeys[0].departs).toBe("2026-12-12T08:15");
    expect((await s.call("route", { from: "Alfa", to: "Est", date: "2027-03-01" })).error.kind).toBe("not_found");
  });
});

describe("departures", () => {
  it("lists the next departures of every line, with trips of the day before past midnight", async () => {
    const s = await connected();
    const d = await s.call("departures", { station: "Centru", time: "08:00", window_minutes: 5 });
    expect(d.departures.map((x: { time: string; line: string; towards: string }) => `${x.time.slice(11)} ${x.line} ${x.towards}`)).toEqual([
      "08:00 M8 Nord",
      "08:04 M9 Est",
    ]);
    const night = await s.call("departures", { station: "Centru 1", date: "2026-12-08", time: "00:00", line: "M9", window_minutes: 10 });
    expect(night.departures).toEqual([expect.objectContaining({ time: "2026-12-08T00:02", line: "M9", towards: "Est" })]);
    const empty = await s.call("departures", { station: "Centru 1", date: "2026-12-08", time: "00:05", window_minutes: 30, limit: 1 });
    expect(empty.note).toMatch(/nothing leaves in the next 30 minutes/);
    expect(empty.departures[0].time).toBe("2026-12-08T05:04");
    // The live feed did not answer (404 here): every time is the timetable's, and the answer says why.
    expect(d.departures.every((x: { time_is: string }) => x.time_is === "scheduled")).toBe(true);
    expect(d.live.source).toBe("the live trip updates answered HTTP 404: every time here is the timetable's");
    // A day ahead is not read live at all.
    expect(night.live.source).toMatch(/only for the next two hours/);
  });

  it("shows the predicted time beside the scheduled one, keeps a late vehicle, leaves out a gone one and marks a cancelled trip", async () => {
    const s = await connected({ tripUpdates: TRIP_UPDATES });
    const d = await s.call("departures", { station: "Centru", time: "08:00", window_minutes: 10 });
    expect(d.departures.map((x: { time: string; time_is: string; line: string; towards: string; status?: string }) => `${x.time.slice(11)} ${x.time_is} ${x.line} ${x.towards}${x.status ? ` ${x.status}` : ""}`)).toEqual([
      "08:00 predicted M8 Nord",
      "08:02 predicted M9 Est",
      "08:03 predicted M9 Est",
      "08:06 cancelled M8 Sud the operator has called this trip off",
      "08:09 scheduled M9 Alfa",
      "08:10 scheduled M8 Nord",
    ]);
    // Eight minutes late: scheduled at Centru 07:54, before the window, still to come.
    expect(d.departures[1]).toMatchObject({ time: "2026-12-07T08:02", scheduled: "2026-12-07T07:54", delay_minutes: 8, in_minutes: 2, from: "Centru 1 (M9)" });
    // A negative delay, written as the reference's ten-byte int32.
    expect(d.departures[2]).toMatchObject({ time: "2026-12-07T08:03", scheduled: "2026-12-07T08:04", delay_minutes: -1 });
    // On time at its first stop: the delay carries to Centru, so the time is a prediction even with no delay.
    expect(d.departures[0]).toMatchObject({ scheduled: "2026-12-07T08:00", delay_minutes: 0 });
    expect(d.departures[4].scheduled).toBeUndefined();
    expect(d.live).toMatchObject({ predicted: 3, scheduled_only: 2, cancelled: 1 });
    expect(d.live.note).toBeUndefined();

    // A line the live feed carries no trip of keeps its timetable, and the answer says so.
    const bus = await s.call("departures", { station: "stop:L1", time: "08:00", window_minutes: 30 });
    expect(bus.departures[0]).toMatchObject({ time: "2026-12-07T08:00", time_is: "scheduled", line: "300" });
    expect(bus.live.note).toBe("the live feed carries no trip of 300 at the moment, so its times are the timetable's");
    // Every call in the minute shares one read.
    expect(s.asked.filter((u) => u.includes("tripUpdates"))).toHaveLength(1);
  });

  it("reads the live feed again once a minute has passed", async () => {
    let clock = MONDAY_8;
    const s = await connected({ tripUpdates: TRIP_UPDATES, clock: () => clock });
    await s.call("departures", { station: "Centru", time: "08:00", window_minutes: 10 });
    clock += 59_000;
    await s.call("departures", { station: "Centru", time: "08:00", window_minutes: 10 });
    expect(s.asked.filter((u) => u.includes("tripUpdates"))).toHaveLength(1);
    clock += 2_000;
    await s.call("departures", { station: "Centru", time: "08:00", window_minutes: 10 });
    expect(s.asked.filter((u) => u.includes("tripUpdates"))).toHaveLength(2);
  });

  it("does not trust a live feed whose header is more than five minutes old", async () => {
    const old = tripUpdatesMessage([{ trip: "M9_LV_0_480", startDate: "20261207", stops: [{ stop: "C1_T", sequence: 1, departure: { delay: 300 } }] }], at("07:50"));
    const s = await connected({ tripUpdates: old });
    const d = await s.call("departures", { station: "Centru 1", line: "M9", time: "08:00", window_minutes: 10 });
    expect(d.departures[0]).toMatchObject({ time: "2026-12-07T08:04", time_is: "scheduled" });
    expect(d.live.source).toMatch(/last refreshed 10 minutes ago/);
  });

  it("takes an update for the service day it names, a dated one for another day never, and an undated one for the trip near now", async () => {
    const message = tripUpdatesMessage(
      [
        // Tomorrow's 08:05 from Est, twenty minutes late: not today's trip.
        { trip: "M9_LV_1_485", startDate: "20261208", stops: [{ stop: "E_R", sequence: 0, departure: { time: at("08:25") } }] },
        // No service day: the trip of today, three minutes late.
        { trip: "M9_LV_1_495", stops: [{ stop: "E_R", sequence: 0, departure: { time: at("08:18") } }] },
      ],
      at("07:59"),
    );
    const s = await connected({ tripUpdates: message });
    const d = await s.call("departures", { station: "Centru 1", line: "M9", time: "08:05", window_minutes: 20 });
    const towardsAlfa = d.departures.filter((x: { towards: string }) => x.towards === "Alfa");
    expect(towardsAlfa.map((x: { time: string; time_is: string }) => `${x.time.slice(11)} ${x.time_is}`)).toEqual(["08:09 scheduled", "08:22 predicted"]);
    expect(towardsAlfa[1]).toMatchObject({ scheduled: "2026-12-07T08:19", delay_minutes: 3 });
  });

  it("predicts a trip of the day before that runs past midnight", async () => {
    // The last M9 leaves Alfa at 23:58 on Monday and calls at Centru 1 at 24:02, Tuesday 00:02.
    const message = tripUpdatesMessage(
      [{ trip: "M9_LV_0_1438", startDate: "20261207", stops: [{ stop: "C1_T", sequence: 1, departure: { time: Date.parse("2026-12-08T00:05:00+02:00") / 1000 } }] }],
      Date.parse("2026-12-07T23:59:30+02:00") / 1000,
    );
    const s = await connected({ tripUpdates: message, now: Date.parse("2026-12-08T00:00:00+02:00") });
    const d = await s.call("departures", { station: "Centru 1", line: "M9", time: "00:00", window_minutes: 10 });
    expect(d.departures).toEqual([expect.objectContaining({ time: "2026-12-08T00:05", time_is: "predicted", scheduled: "2026-12-08T00:02", delay_minutes: 3, towards: "Est" })]);
  });
});

describe("station", () => {
  it("shows both halls, the exits and how to reach them, amenities and first and last trains", async () => {
    const s = await connected();
    const st = await s.call("station", { station: "Centru" });
    expect(st.lines).toEqual(["M8", "M9"]);
    const metro = st.platforms.filter((p: { lines: string[] }) => p.lines.some((l) => l.startsWith("M")));
    expect(metro.map((p: { name: string; lines: string[] }) => `${p.name} ${p.lines.join("/")}`).sort()).toEqual([
      "Centru 1 (M9) M9",
      "Centru 1 (M9) M9",
      "Centru 2 (M8) M8",
      "Centru 2 (M8) M8",
    ]);
    expect(st.entrances).toEqual([
      expect.objectContaining({ name: "Scări Centru 1 (M9) A", street: "Bd. Exemplu", ways: ["stairs", "escalator (up to the street only)"], level: "Street" }),
      expect.objectContaining({ name: "Lift Centru 2 (M8) B", street: "Str. Model", ways: ["elevator"] }),
    ]);
    expect(st.amenities).toEqual(["restrooms"]);
    expect(st.levels).toEqual(["Underground", "Street"]);
    const weekday = st.first_and_last.weekday;
    expect(weekday.date).toBe("2026-12-07");
    expect(weekday.departures).toContainEqual(expect.objectContaining({ line: "M9", towards: "Est", first: "05:04", last: "00:02 (+1 day)" }));
    expect(st.first_and_last.sunday.departures.some((d: { line: string }) => d.line === "M8")).toBe(false);
  });

  it("flags a hall whose name claims a line that does not call there", async () => {
    const swapped = { ...FIXTURE_FILES, "stops.txt": (FIXTURE_FILES["stops.txt"] ?? "").replace("C1_T,Centru 1 (M9)", "C1_T,Centru 1 (M8)") };
    const s = await connected({ env: { BUCHAREST_TRANSIT_FEED_FILE: feedFile(zipOf(swapped)) } });
    const st = await s.call("station", { station: "Centru" });
    expect(st.platforms.find((p: { id: string }) => p.id === "C1_T").feed_note).toContain("M9 trains calling here");
  });
});

describe("line", () => {
  it("gives the stops in order with minutes, and how often it runs", async () => {
    const s = await connected();
    const l = await s.call("line", { line: "m9" });
    expect(l).toMatchObject({ line: "M9", mode: "metro", operator: "Metro Exemplu SA", color: "#F8C301" });
    const east = l.directions.find((d: { towards: string }) => d.towards === "Est");
    expect(east.stops).toEqual([
      { name: "Alfa", id: "A_T", minutes: 0 },
      { name: "Centru 1 (M9)", id: "C1_T", minutes: 4 },
      { name: "Est", id: "E_T", minutes: 8 },
    ]);
    expect(east.frequency.weekday).toMatchObject({ first: "05:00", last: "23:58" });
    expect(east.frequency.weekday.every).toContainEqual(expect.objectContaining({ when: "morning peak (07:00-10:00)", typical_minutes: 10 }));
    expect(east.frequency.saturday.every).toContainEqual(expect.objectContaining({ when: "midday (10:00-16:00)", typical_minutes: 15 }));
    expect((await s.call("line", { line: "M7" })).error.kind).toBe("not_found");
  });
});

describe("alerts", () => {
  it("reads the live alerts and filters them by line and station", async () => {
    const s = await connected();
    const all = await s.call("alerts");
    expect(all.alerts.map((a: { id: string }) => a.id)).toEqual(["works-m9", "lift-centru"]);
    expect(all.alerts[0]).toMatchObject({ header: { ro: "Lucrări pe M9", en: "Works on M9" }, effect: "reduced service", cause: "construction", lines: ["M9"], in_effect_now: true });
    expect((await s.call("alerts", { line: "M8" })).alerts).toEqual([]);
    expect((await s.call("alerts", { station: "Centru" })).alerts.map((a: { id: string }) => a.id)).toEqual(["lift-centru"]);
    expect((await s.call("alerts", { include_upcoming: true })).alerts.map((a: { id: string }) => a.id)).toContain("later");
    // Four calls within a minute read the publisher once.
    expect(s.asked.filter((u) => u.includes("serviceAlerts"))).toHaveLength(1);
  });
});

describe("the feed on disk", () => {
  it("downloads once, then asks with its ETag and keeps the copy on a 304", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "bt-state-"));
    const zip = fixtureZip();
    const asked: { url: string; etag: string | null }[] = [];
    const publisher = (async (input: string | URL | Request, init?: RequestInit) => {
      // route reads the live trip updates too; only the timetable's requests are counted here.
      if (String(input).includes("tripUpdates")) return new Response("not here", { status: 404 });
      const etag = new Headers(init?.headers).get("if-none-match");
      asked.push({ url: String(input), etag });
      if (etag === '"v1"') return new Response(null, { status: 304 });
      return new Response(new Uint8Array(zip), { status: 200, headers: { etag: '"v1"', "last-modified": "Wed, 04 Nov 2026 15:06:37 GMT" } });
    }) as typeof fetch;
    const env = { BUCHAREST_TRANSIT_STATE_DIR: stateDir, BUCHAREST_TRANSIT_FEED_URL: "https://feeds.example.com/city.zip" };
    const first = await connected({ env, fetch: publisher });
    expect((await first.call("health")).feed).toMatchObject({ version: "9.9.9-test", etag: '"v1"', url: "https://feeds.example.com/city.zip" });
    expect(readFileSync(join(stateDir, "feed.zip")).equals(zip)).toBe(true);
    await first.call("route", { from: "Alfa", to: "Est" });
    expect(asked).toHaveLength(1);

    // A restart within the week reads the disk and asks nobody.
    await (await connected({ env, fetch: publisher })).call("health");
    expect(asked).toHaveLength(1);

    // Eight days later the publisher is asked, with the ETag, and answers 304.
    const later = await connected({ env, fetch: publisher, now: MONDAY_8 + 8 * 86_400_000 });
    expect((await later.call("health")).feed.version).toBe("9.9.9-test");
    expect(asked.at(-1)).toEqual({ url: "https://feeds.example.com/city.zip", etag: '"v1"' });
  });

  it("keeps answering from disk when the publisher is down, and never replaces a good feed with a broken one", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "bt-state-"));
    const env = { BUCHAREST_TRANSIT_STATE_DIR: stateDir };
    const good = (async () => new Response(new Uint8Array(fixtureZip()), { status: 200, headers: { etag: '"v1"' } })) as typeof fetch;
    await (await connected({ env, fetch: good })).call("health");
    const broken = (async () => new Response("<html>maintenance</html>", { status: 200, headers: { etag: '"v2"' } })) as typeof fetch;
    const h = await (await connected({ env, fetch: broken, now: MONDAY_8 + 8 * 86_400_000 })).call("health");
    expect(h.feed.etag).toBe('"v1"');
    expect(h.stale).toMatch(/not a readable ZIP/);
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const d = await (await connected({ env, fetch: down, now: MONDAY_8 + 8 * 86_400_000 })).call("route", { from: "Alfa", to: "Est", date: "2026-12-16", depart_at: "08:00" });
    expect(d.journeys[0].departs).toBe("2026-12-16T08:00");
  });

  it("answers a config-free start with a clear error when the publisher cannot be reached", async () => {
    const env = { BUCHAREST_TRANSIT_STATE_DIR: mkdtempSync(join(tmpdir(), "bt-state-")) };
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const h = await (await connected({ env, fetch: down })).call("health");
    expect(h.error).toMatchObject({ kind: "api", status: 0 });
  });
});

describe("fares", () => {
  it("starts a new surface ticket once 90 minutes have passed", () => {
    const fares = {
      products: [{ id: "bus", name: "Surface ride", amount: "2.50", currency: "RON", media: "cemv" }],
      media: [{ id: "cemv", name: "Card bancar", type: 3 }],
      legRules: [{ group: "surface_only_trip", network: "surface_network", product: "bus" }],
      transferRules: [{ from: "surface_only_trip", to: "surface_only_trip", transferCount: -1, durationLimit: 5400, durationLimitType: 0, fareTransferType: 0 }],
      routeNetworks: new Map<string, string>(),
    };
    const ride = (departs: number, arrives: number) => ({ network: "surface_network", departs, arrives });
    expect(fareOf(fares, [ride(0, 1800), ride(2000, 4000)])?.total).toBe("2.50");
    expect(fareOf(fares, [ride(0, 1800), ride(4000, 6000)])).toMatchObject({ total: "5.00", tickets: [{ rides: [1] }, { rides: [2] }] });
  });
});

describe("the tool surface", () => {
  it("is classified and stable", async () => {
    const s = await connected();
    const { tools } = await s.client.listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("./tools.snapshot.json");
    expect(() => checkPolicy("bucharest-transit", (server) => registerAll(server, buildDeps({ env: {} })), POLICY)).not.toThrow();
  });

  it("folds diacritics and cedillas alike", () => {
    expect(normalised("Piața Unirii 1 (M1/3)")).toBe("piata unirii 1 m1 3");
    expect(normalised("Ştefan cel Mare")).toBe(normalised("Ștefan cel Mare"));
  });
});

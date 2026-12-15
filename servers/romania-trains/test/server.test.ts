/**
 * The server as a client sees it, through the kit's guard, against a fake
 * data.gov.ro and a fake Infofer live map. Every station, train and operator
 * here is invented; the XML has Infofer's shape (trnIfSchema_v4). No network.
 */
import { checkPolicy, connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";
import { describe, expect, it } from "vitest";

import { buildDeps } from "../src/composition.js";
import { normalised } from "../src/domain/text.js";
import { delayOf } from "../src/infra/liveMap.js";
import { decode } from "../src/infra/xml.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";

import { fake, NOW } from "./fixtures.js";

const connected = async (overrides: Readonly<Record<string, Response>> = {}) => {
  const clock = { t: NOW };
  const asked: string[] = [];
  const fetch = fake(asked, overrides);
  const deps = buildDeps({ now: () => clock.t, dataGov: { fetch, sleep: async () => undefined }, liveMap: { fetch, sleep: async () => undefined } });
  const server = new McpServer({ name: "romania-trains", version: "test" });
  registerAll(guard(server, { service: "romania-trains", policy: POLICY, log: () => undefined }), deps);
  const client = await connectInMemory(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(result.content[0]?.text ?? "{}");
  };
  return { call, client, asked, clock };
};

describe("loading the catalogue", () => {
  it("reads every dataset with a current timetable, drops one whose validity is over and reports one with none", async () => {
    const s = await connected();
    const health = await s.call("health");
    expect(health).toMatchObject({ ok: true, today: "2026-12-14", covers: { from: "2026-12-13", to: "2027-12-11" }, operators: 2, trains: 4 });
    expect(s.asked).not.toContain("/files/one-2020.xml");
    expect(s.asked).not.toContain("/files/gone.xml");
    const ops = await s.call("operators");
    expect(ops.operators.map((o: { id: string }) => o.id)).toEqual(["op-two", "op-one"]);
    expect(ops.operators.find((o: { id: string }) => o.id === "op-two")).toMatchObject({ name: "Operator Doi", licence: "Creative Commons Attribution 4.0" });
    expect(ops.skipped).toEqual([{ id: "op-gone", name: "Operator Vechi", reason: "latest timetable published is 2016-2017" }]);
  });

  it("reads the catalogue once for many calls, and a file again only when it changed", async () => {
    const s = await connected();
    await s.call("health");
    await s.call("find_station", { query: "bravo" });
    expect(s.asked.filter((p) => p === "/files/one-2027.xml")).toHaveLength(1);
    s.clock.t += 7 * 3_600_000;
    await s.call("health");
    expect(s.asked.filter((p) => p === "/api/3/action/package_search")).toHaveLength(2);
    expect(s.asked.filter((p) => p === "/files/one-2027.xml")).toHaveLength(1);
  });

  it("keeps answering from what it read when one file is an HTML page, and says which", async () => {
    const s = await connected({ "/files/two-2027.xml": new Response("<!doctype html><html><body>maintenance</body></html>", { headers: { "content-type": "text/html" } }) });
    const health = await s.call("health");
    expect(health.trains).toBe(2);
    expect(health.failures).toEqual([{ operator: "Operator Doi", file: "Mers tren - Operator Doi 2026-2027", message: expect.stringContaining("HTML page") }]);
  });
});

describe("stations", () => {
  it("finds a station typed without diacritics and names it with comma-below letters", async () => {
    const s = await connected();
    const found = await s.call("find_station", { query: "stefanesti" });
    expect(found.stations).toEqual([{ code: "300", name: "Ștefănești Vale", trains: 4 }]);
    expect(normalised("Bucureşti Nord Gr.A")).toBe("bucuresti nord gr a");
  });

  it("never lists a station the trains only pass through", async () => {
    const s = await connected();
    expect((await s.call("find_station", { query: "halta" })).stations).toEqual([]);
  });

  it("lets a name stand for the few stations it starts, and refuses one that matches nothing", async () => {
    const s = await connected();
    const board = await s.call("station_board", { station: "Delta", kind: "arrivals", date: "2026-12-14", from_time: "00:00" });
    expect(board.stations.map((x: { name: string }) => x.name)).toEqual(["Delta Est", "Delta Vest"]);
    expect(board.trains.map((t: { number: string }) => t.number)).toEqual(["300", "301"]);
    const none = await s.call("station_board", { station: "Zulu" });
    expect(none.error.kind).toBe("input");
  });
});

describe("station_board", () => {
  it("counts a night train's arrival after midnight on the day it happens, not the day it left", async () => {
    const s = await connected();
    const arrivals = await s.call("station_board", { station: "stefanesti vale", kind: "arrivals", date: "2026-12-15", from_time: "00:00" });
    expect(arrivals.trains[0]).toMatchObject({ number: "200", time: "2026-12-15T00:45", operator: "Operator Unu", from: "Bravo", to: "Ștefănești Vale" });
    const departures = await s.call("station_board", { station: "Bravo", date: "2026-12-14", from_time: "00:00" });
    expect(departures.trains.map((t: { number: string; time: string }) => `${t.number} ${t.time}`)).toEqual(["100 2026-12-14T09:01", "200 2026-12-14T23:30"]);
  });

  it("starts from now today, and keeps to the weekdays and the holidays of each train's calendar", async () => {
    const s = await connected();
    s.clock.t = Date.UTC(2026, 11, 14, 7, 30); // 09:30 Bucharest: train 100 left Bravo at 09:01
    expect((await s.call("station_board", { station: "Bravo" })).trains.map((t: { number: string }) => t.number)).toEqual(["200"]);
    const saturday = await s.call("station_board", { station: "Alfa Nord", date: "2026-12-19", from_time: "00:00" });
    expect(saturday.trains).toEqual([]);
    const christmas = await s.call("station_board", { station: "Alfa Nord", date: "2026-12-25", from_time: "00:00" });
    expect(christmas.trains).toEqual([]);
  });

  it("refuses a day outside the timetables", async () => {
    const s = await connected();
    expect((await s.call("station_board", { station: "Bravo", date: "2028-01-10" })).error.kind).toBe("not_found");
  });
});

describe("journeys", () => {
  it("changes between operators where the trains meet, with the transfer time asked", async () => {
    const s = await connected();
    const j = await s.call("journeys", { from: "Alfa Nord", to: "Delta Est", date: "2026-12-14", after: "07:00" });
    expect(j.journeys).toHaveLength(1);
    expect(j.journeys[0]).toMatchObject({ departs: "2026-12-14T08:00", arrives: "2026-12-14T11:00", changes: 1, duration_minutes: 180, operators: ["Operator Unu", "Operator Doi"] });
    expect(j.journeys[0].legs.map((l: { train: string; from: string; to: string }) => `${l.train} ${l.from} > ${l.to}`)).toEqual([
      "100 Alfa Nord > Ștefănești Vale",
      "300 Ștefănești Vale > Delta Est",
    ]);
    expect(j.journeys[0].legs[0]).toMatchObject({ stops: 1, km: 30 });
    const tight = await s.call("journeys", { from: "Alfa Nord", to: "Delta Est", date: "2026-12-14", after: "07:00", min_transfer_minutes: 30 });
    expect(tight.journeys).toEqual([]);
    expect(tight.note).toContain("no journey");
    const direct = await s.call("journeys", { from: "alfa nord", to: "delta est", date: "2026-12-14", after: "07:00", max_changes: 0 });
    expect(direct.journeys).toEqual([]);
  });

  it("rides a night train past midnight", async () => {
    const s = await connected();
    const j = await s.call("journeys", { from: "Bravo", to: "Stefanesti Vale", date: "2026-12-14", after: "12:00" });
    expect(j.journeys[0]).toMatchObject({ departs: "2026-12-14T23:30", arrives: "2026-12-15T00:45", changes: 0 });
  });
});

describe("train", () => {
  it("gives the stops with each one's day, and the calendar with its holiday gap and weekdays", async () => {
    const s = await connected();
    const t = await s.call("train", { number: "0100", date: "2026-12-19" });
    const one = t.trains[0];
    expect(one).toMatchObject({ number: "100", category: "R", operator: "Operator Unu", from: "Alfa Nord", to: "Ștefănești Vale", runs_on_date: false, km: 30 });
    expect(one.next_runs.slice(0, 3)).toEqual(["2026-12-21", "2026-12-22", "2026-12-23"]);
    expect(one.calendar[0]).toEqual({ from: "2026-12-13", to: "2026-12-24", weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri"] });
    expect(one.stops.map((x: { name: string }) => x.name)).toEqual(["Alfa Nord", "Bravo", "Ștefănești Vale"]);
    const night = (await s.call("train", { number: "200" })).trains[0];
    expect(night.stops.at(-1)).toMatchObject({ arrives: "00:45", arrives_day: 1 });
    expect((await s.call("train", { number: "777" })).error.kind).toBe("not_found");
  });
});

describe("live_trains", () => {
  it("reads delay and position off the live map, joins the timetable, and never calls a missing train cancelled", async () => {
    const s = await connected();
    // Before any timetable is loaded, the live answer does not wait for one: no operator yet.
    expect((await s.call("live_trains", { numbers: ["200"] })).trains[0].operator).toBeUndefined();
    await s.call("health");
    const live = await s.call("live_trains", { numbers: ["200", "100"] });
    expect(live.trains).toEqual([
      {
        number: "200",
        category: "IR",
        operator: "Operator Unu",
        from: "Bravo",
        to: "Ștefănești Vale",
        delay_minutes: 12,
        map_says: "12 min întârziere",
        position: { latitude: 45.5, longitude: 25.5, bearing: 90.5 },
        position_is: "estimated",
        last_report: "23:40",
        running_date: "2026-12-14",
      },
    ]);
    expect(live.no_live_data).toEqual([{ number: "100", note: expect.stringContaining("not proof that it is cancelled") }]);
    const listed = await s.call("live_trains", {});
    expect(listed.trains.map((t: { number: string; delay_minutes: number }) => `${t.number} ${t.delay_minutes}`)).toEqual(["301 36", "200 12", "300 0"]);
    expect(listed.trains[0]).toMatchObject({ position: { latitude: 44.36, longitude: 25.77, bearing: 67 }, position_is: "gps", last_report: "0:05", category: "R" });
    expect(listed.trains[2]).toMatchObject({ position_is: "reported", last_report: "23:41" });
    expect((await s.call("live_trains", { numbers: ["200"], min_delay_minutes: 5 })).error.kind).toBe("input");
    await s.call("live_trains", { min_delay_minutes: 5 });
    expect(s.asked.filter((p) => p === "/ro-RO/Trains/LoadMapPartial")).toHaveLength(1);
    expect(s.asked.some((p) => p.includes("TrainsResult") || p.includes("StationsResult"))).toBe(false);
  });

  it("reads an entity once", () => {
    expect(decode("Cluj &amp; Turda &amp;lt;x&amp;gt; &#537;i &#x219;i")).toBe("Cluj & Turda &lt;x&gt; și și");
  });

  it("reads the map's words for early, on time and late", () => {
    expect(delayOf("3 min întârziere")).toBe(3);
    expect(delayOf("fără întârziere")).toBe(0);
    expect(delayOf("2 min mai devreme")).toBe(-2);
    expect(delayOf("anulat")).toBeUndefined();
  });
});

describe("the tool surface", () => {
  it("is classified and stable", async () => {
    const s = await connected();
    const { tools } = await s.client.listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("./tools.snapshot.json");
    expect(() => checkPolicy("romania-trains", (server) => registerAll(server, buildDeps()), POLICY)).not.toThrow();
  });
});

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
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";

type Section = { from: [string, string]; to: [string, string]; dep: number; arr: number; stop: "C" | "N" | "A" | "T"; km?: number };

const h = (hh: number, mm = 0): number => hh * 3600 + mm * 60;

/** Infofer's ElementTrasa list for a route; times may pass midnight, written wrapped as Infofer writes them. */
const trasa = (sections: readonly Section[]): string =>
  sections
    .map(
      (s, i) =>
        `<ElementTrasa Ajustari="0" CodStaDest="${s.to[0]}" CodStaOrigine="${s.from[0]}" DenStaDestinatie="${s.to[1]}" DenStaOrigine="${s.from[1]}" ` +
        `Km="${s.km ?? 10000}" OraP="${s.dep % 86400}" OraS="${s.arr % 86400}" Secventa="${i + 1}" StationareSecunde="60" TipOprire="${s.stop}"/>`,
    )
    .join("");

const tren = (number: string, category: string, sections: readonly Section[], calendar: string): string =>
  `<Tren CategorieTren="${category}" Numar="${number}" Operator="1000001"><Trase><Trasa Id="1" Tip="Implicita">${trasa(sections)}<ModificariInParcurs/></Trasa></Trase><Grupe/><RestrictiiTren>${calendar}</RestrictiiTren></Tren>`;

const xml = (from: string, to: string, trains: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><XmlIf encoding="UTF-8" version="1.0"><XmlMts><Mt DataExport="20261201" MtValabilDeLa="${from}" MtValabilPinaLa="${to}" Versiune="1"><Trenuri>${trains}</Trenuri></Mt></XmlMts></XmlIf>`;

const ALFA: [string, string] = ["100", "Alfa Nord"];
const HALT: [string, string] = ["150", "Halta Mică"];
const BRAVO: [string, string] = ["200", "Bravo"];
const STEF: [string, string] = ["300", "Ştefăneşti Vale"]; // cedilla letters, as Infofer often writes them
const DELTA: [string, string] = ["400", "Delta Est"];
const DELTA2: [string, string] = ["401", "Delta Vest"];

/** Monday to Friday (bits 0-4) plus the high bits Infofer sets that are not weekdays; a holiday gap on 2026-12-25. */
const WEEKDAYS_WITH_GAP =
  '<CalendarTren DeLa="20261213" Id="1" PinaLa="20261224" Tip="Da" Zile="16671"/><CalendarTren DeLa="20261226" Id="2" PinaLa="20271211" Tip="Da" Zile="16671"/>';
const EVERY_DAY = '<CalendarTren DeLa="20261213" Id="1" PinaLa="20271211" Tip="Da" Zile="16767"/>';

const OP_ONE_2027 = xml(
  "20261213",
  "20271211",
  // 100: Alfa Nord 08:00, passes Halta Mică, stops at Bravo 09:00-09:01, Ștefănești Vale 10:00.
  tren(
    "100",
    "R",
    [
      { from: ALFA, to: HALT, dep: h(8), arr: h(8, 30), stop: "C" },
      { from: HALT, to: BRAVO, dep: h(8, 30), arr: h(9), stop: "N" },
      { from: BRAVO, to: STEF, dep: h(9, 1), arr: h(10), stop: "C" },
    ],
    WEEKDAYS_WITH_GAP,
  ) +
    // 200: a night train, Bravo 23:30 to Ștefănești Vale 00:45 the next day.
    tren("200", "IR", [{ from: BRAVO, to: STEF, dep: h(23, 30), arr: h(24, 45), stop: "C" }], EVERY_DAY),
);
const OP_TWO_2027 = xml(
  "20261213",
  "20271211",
  // 300: no calendar at all, so every day; Ștefănești Vale 10:20 to Delta Est 11:00.
  tren("300", "R-E", [{ from: STEF, to: DELTA, dep: h(10, 20), arr: h(11), stop: "C" }], "") +
    tren("301", "R", [{ from: STEF, to: DELTA2, dep: h(12), arr: h(12, 30), stop: "C" }], ""),
);
/** Last year's timetable, over before the day the tests run: read, then dropped. */
const OP_TWO_2026 = xml("20251214", "20261212", tren("999", "R", [{ from: ALFA, to: DELTA, dep: h(6), arr: h(7), stop: "C" }], ""));

const dataset = (name: string, title: string, resources: readonly { name: string; file: string; modified: string }[], licence = "OGL-ROU-1.0") => ({
  name,
  title,
  license_title: licence,
  license_url: "https://data.gov.ro/pages/licence",
  resources: resources.map((r) => ({ name: r.name, url: `https://data.gov.ro/files/${r.file}`, last_modified: r.modified })),
});

const CATALOGUE = {
  success: true,
  result: {
    results: [
      dataset("op-one", "Mers tren - Operator Unu", [
        { name: "Mers tren - Operator Unu 2026-2027", file: "one-2027.xml", modified: "2026-12-01T10:00:00" },
        { name: "Mers tren - Operator Unu 2019-2020", file: "one-2020.xml", modified: "2019-12-01T10:00:00" },
      ]),
      dataset("op-two", "Mers tren - Operator Doi", [
        { name: "Mers tren - Operator Doi 2026-2027", file: "two-2027.xml", modified: "2026-12-01T10:00:00" },
        { name: "Mers tren - Operator Doi 2025-2026", file: "two-2026.xml", modified: "2025-12-01T10:00:00" },
      ], "Creative Commons Attribution 4.0"),
      dataset("op-gone", "Mers tren - Operator Vechi", [{ name: "Mers tren - Operator Vechi 2016-2017", file: "gone.xml", modified: "2016-12-01T10:00:00" }]),
    ],
  },
};

const MAP = `
  var icon=L.svgIcon({ iconHtml: \`<tspan>IR</tspan>\`, borderColor: '#004ba0', bearing: 90.5, });
  var theoreticalGpsPositionLatitude = 45.5; var theoreticalGpsPositionLongitude = 25.5;
  marker = L.marker([theoreticalGpsPositionLatitude, theoreticalGpsPositionLongitude],{icon:icon}).bindPopup(\`
    <span class="span-train-category-ir">IR </span>
    <a href="/ro-RO/Trains?TrainRunningNumber=0200&amp;Date=14.12.2026">0200</a>
    <span class=color-firebrick><b>12 min</b> &#xEE;nt&#xE2;rziere</span>
    <div class="my-1 p-1 alert alert-success">Pozi&#x21B;ie ESTIMAT&#x102; pe baza raport&#x103;rii CFR de la 23:40</div>\`);
  searchMarkers["0200"] = marker;
  var icon=L.svgIcon({ iconHtml: \`<tspan>R</tspan>\`, bearing: 10, });
  var theoreticalGpsPositionLatitude = 46.1; var theoreticalGpsPositionLongitude = 24.2;
  marker = L.marker([1,1]).bindPopup(\`<span class="span-train-category-r">R </span>
    <a href="/ro-RO/Trains?TrainRunningNumber=300&amp;Date=14.12.2026">300</a>
    <span class=color-darkgreen>f&#x103;r&#x103; &#xEE;nt&#xE2;rziere</span>
    <div class="alert alert-warning">RAPORTAT de personalul CFR la 23:41</div>\`);
  searchMarkers["300"] = marker;
  var icon=L.svgIcon({ iconHtml: \`<tspan>R</tspan>\`, bearing: 67, });
  var lastGpsPositionLatitude = 44.36; var lastGpsPositionLongitude = 25.77;
  marker = L.marker([lastGpsPositionLatitude, lastGpsPositionLongitude]).bindPopup(\`<span class="span-train-category-r">
      R
    </span>
    <a href="/ro-RO/Trains?TrainRunningNumber=301&amp;Date=14.12.2026">301</a>
    <span class=color-firebrick><b>36 min</b> &#xEE;nt&#xE2;rziere</span>
    <div class="my-1 p-1 alert alert-success">Ultima pozi&#x21B;ie GPS la 0:05</div>\`);
  searchMarkers["301"] = marker;
  L.map('map');`;

const FILES: Readonly<Record<string, string>> = {
  "/files/one-2027.xml": OP_ONE_2027,
  "/files/two-2027.xml": OP_TWO_2027,
  "/files/two-2026.xml": OP_TWO_2026,
};

/** 2026-12-14 06:00 in Bucharest, a Monday. */
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);

const fake = (asked: string[], overrides: Readonly<Record<string, Response>> = {}): typeof globalThis.fetch =>
  (async (input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = new URL(String(input));
    asked.push(url.pathname);
    const override = overrides[url.pathname];
    if (override !== undefined) return override.clone();
    if (url.origin === "https://data.gov.ro" && url.pathname === "/api/3/action/package_search") return Response.json(CATALOGUE);
    if (url.origin === "https://mersultrenurilor.infofer.ro" && url.pathname === "/ro-RO/Trains/LoadMapPartial") return new Response(MAP, { headers: { "content-type": "text/html" } });
    const file = url.origin === "https://data.gov.ro" ? FILES[url.pathname] : undefined;
    if (file === undefined) return new Response("<html><body>Not Found</body></html>", { status: 404, headers: { "content-type": "text/html" } });
    return new Response(file, { headers: { "content-type": "application/xml" } });
  }) as typeof globalThis.fetch;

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

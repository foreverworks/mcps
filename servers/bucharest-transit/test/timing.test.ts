/**
 * Times the timetable leaves blank, placed by distance, and live predictions
 * laid over the timetable: the pure functions, on small invented feeds.
 */
import { describe, expect, it } from "vitest";

import { predictAt, type TripUpdate } from "../src/domain/realtime.js";
import { distancesAlongShape } from "../src/domain/timing.js";
import { feedOf } from "../src/infra/gtfs.js";
import { tripUpdatesOf } from "../src/infra/tripUpdates.js";
import { openZip } from "../src/infra/zip.js";
import { fixtureZip, tripUpdatesMessage, zipOf } from "./fixture.js";

/**
 * Four stops on a line running east along latitude 45, at 0, 0.01, 0.03 and
 * 0.04 degrees from the first: 0, 786, 2359 and 3145 metres. Each trip is
 * timed only at its ends, 10:00:00 and 10:08:00, and differs in what tells
 * the distance between.
 */
const LINE = [
  ["Q0", 45, 25.0],
  ["Q1", 45, 25.01],
  ["Q2", 45, 25.03],
  ["Q3", 45, 25.04],
] as const;

const tinyFeed = (): ReturnType<typeof feedOf> => {
  const trips = [
    // A shape that bends a kilometre north between Q1 and Q2: that stretch is longer than the straight line.
    ["T_SHAPE", "BEND", ["", "", "", ""]],
    // No shape: the straight lines between the stops.
    ["T_LINE", "", ["", "", "", ""]],
    // shape_dist_traveled that runs backwards, or never moves, is not used: the shape decides.
    ["T_BACKWARDS", "BEND", ["0", "5", "2", "10"]],
    ["T_ZERO", "BEND", ["0", "0", "0", "0"]],
    // A shape two kilometres away is not this trip's line: the straight lines again.
    ["T_FAR", "FAR", ["", "", "", ""]],
    // The feed's own shape_dist_traveled wins over any geometry.
    ["T_DIST", "BEND", ["0", "1", "2", "10"]],
  ] as const;
  const stopTimes = trips.flatMap(([id, , dist]) =>
    LINE.map(([stop], k) => {
      const time = k === 0 ? "10:00:00" : k === LINE.length - 1 ? "10:08:00" : "";
      return `${id},${time},${time},${stop},${k},${dist[k]}`;
    }),
  );
  // Every stop in one place: no distance to go by, so time is spread by stop count.
  for (let k = 0; k < 4; k += 1) {
    const time = k === 0 ? "10:00:00" : k === 3 ? "10:08:00" : "";
    stopTimes.push(`T_FLAT,${time},${time},Z,${k},`);
  }
  // Two untimed stops at one place share a time.
  ["Q0", "Q1", "Q1B", "Q3"].forEach((stop, k) => {
    const time = k === 0 ? "10:00:00" : k === 3 ? "10:08:00" : "";
    stopTimes.push(`T_TIE,${time},${time},${stop},${k},`);
  });
  // A loop that ends where it starts, timed everywhere, with stop_sequence counting in tens.
  ["Q0", "Q1", "Q2", "Q0"].forEach((stop, k) => {
    const time = ["10:00:00", "10:02:00", "10:06:00", "10:08:00"][k];
    stopTimes.push(`T_LOOP,${time},${time},${stop},${k * 10},`);
  });
  const shape = (id: string, points: readonly (readonly [number, number])[]): string[] => points.map(([lat, lon], k) => `${id},${lat},${lon},${k}`);
  return feedOf(
    openZip(
      zipOf({
        "agency.txt": "agency_id,agency_name,agency_url,agency_timezone\nX,Example Transit,https://transit.example.com,Europe/Bucharest\n",
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nW,1,1,1,1,1,1,1,20261101,20270131\n",
        "routes.txt": "route_id,agency_id,route_short_name,route_long_name,route_type\nR,X,R1,Line,1\n",
        "stops.txt": ["stop_id,stop_name,stop_lat,stop_lon", ...LINE.map(([id, lat, lon]) => `${id},${id},${lat},${lon}`), "Z,Z,45,25", "Q1B,Q1B,45,25.01"].join("\n"),
        "trips.txt": ["route_id,service_id,trip_id,trip_headsign,direction_id,shape_id", ...trips.map(([id, shapeId]) => `R,W,${id},East,0,${shapeId}`), "R,W,T_FLAT,East,0,", "R,W,T_TIE,East,0,", "R,W,T_LOOP,Loop,0,"].join("\n"),
        "stop_times.txt": `trip_id,arrival_time,departure_time,stop_id,stop_sequence,shape_dist_traveled\n${stopTimes.join("\n")}\n`,
        "shapes.txt": [
          "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence",
          ...shape("BEND", [
            [45, 25.0],
            [45, 25.01],
            [45.009, 25.02],
            [45, 25.03],
            [45, 25.04],
          ]),
          ...shape("FAR", [
            [45.02, 25.0],
            [45.02, 25.04],
          ]),
        ].join("\n"),
      }),
    ),
  );
};

const clockOf = (seconds: number): string => `${String(Math.floor(seconds / 3600)).padStart(2, "0")}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

describe("untimed stops", () => {
  const feed = tinyFeed();
  const timesOf = (id: string): string[] => {
    const t = feed.trips.find((x) => x.id === id);
    if (t === undefined) throw new Error(`no trip ${id}`);
    return Array.from(feed.stopTimes.departure.subarray(t.first, t.first + t.count), clockOf);
  };

  it("are placed by distance along the trip's shape", () => {
    // Along the bend: about 0, 786, 3332 and 4118 metres, over 480 seconds.
    expect(timesOf("T_SHAPE")).toEqual(["10:00:00", "10:01:32", "10:06:28", "10:08:00"]);
  });

  it("go by the straight lines between stops when the trip has no shape, or one that does not follow its stops", () => {
    expect(timesOf("T_LINE")).toEqual(["10:00:00", "10:02:00", "10:06:00", "10:08:00"]);
    expect(timesOf("T_FAR")).toEqual(timesOf("T_LINE"));
  });

  it("follow the feed's own shape_dist_traveled when it has one that makes sense", () => {
    expect(timesOf("T_DIST")).toEqual(["10:00:00", "10:00:48", "10:01:36", "10:08:00"]);
    expect(timesOf("T_BACKWARDS")).toEqual(timesOf("T_SHAPE"));
    expect(timesOf("T_ZERO")).toEqual(timesOf("T_SHAPE"));
  });

  it("give two stops at one place the same time", () => {
    expect(timesOf("T_TIE")).toEqual(["10:00:00", "10:02:00", "10:02:00", "10:08:00"]);
  });

  it("fall back to an even spread by stop count when distance tells nothing", () => {
    expect(timesOf("T_FLAT")).toEqual(["10:00:00", "10:02:40", "10:05:20", "10:08:00"]);
  });

  it("keep their order on a shape that runs out and back", () => {
    // Out from the origin to 0.01 degrees east and back: the third stop is on the way back, not beside the first.
    const shape = [
      { lat: 0, lon: 0 },
      { lat: 0, lon: 0.01 },
      { lat: 0, lon: 0 },
    ];
    const d = distancesAlongShape(shape, [
      { lat: 0, lon: 0.001 },
      { lat: 0, lon: 0.01 },
      { lat: 0, lon: 0.001 },
    ]);
    expect(d?.map((x) => Math.round(x))).toEqual([111, 1112, 2113]);
  });

  it("leave a stop without a position off the shape, so the straight lines decide", () => {
    expect(distancesAlongShape([{ lat: 45, lon: 25 }, { lat: 45, lon: 25.04 }], [{ lat: 45, lon: 25 }, { lat: Number.NaN, lon: Number.NaN }])).toBeUndefined();
  });
});

describe("live predictions", () => {
  const feed = feedOf(openZip(fixtureZip()));
  /** The 08:00 M9 towards Est: Alfa 08:00, Centru 1 08:04, Est 08:08 on Monday 2026-12-07 (UTC+2). */
  const trip = feed.trips.findIndex((t) => t.id === "M9_LV_0_480");
  const dayStart = Date.parse("2026-12-07T00:00:00+02:00") / 1000;
  const at = (hhmm: string): number => Date.parse(`2026-12-07T${hhmm}:00+02:00`) / 1000;
  const update = (stops: TripUpdate["stops"], extra: Partial<TripUpdate> = {}): TripUpdate => ({
    tripId: "M9_LV_0_480",
    routeId: "M9",
    startDate: "2026-12-07",
    relationship: "scheduled",
    timestamp: undefined,
    delay: undefined,
    stops,
    ...extra,
  });
  const stop = (stopId: string, departure: number | undefined, relationship: TripUpdate["stops"][number]["relationship"] = "scheduled"): TripUpdate["stops"][number] => ({
    sequence: undefined,
    stopId,
    arrival: undefined,
    departure: departure === undefined ? undefined : { time: departure, delay: undefined },
    relationship,
  });

  it("read the reference's message, negative delays included", () => {
    const message = tripUpdatesMessage([{ trip: "M9_LV_0_480", route: "M9", startDate: "20261207", delay: -90, stops: [{ stop: "C1_T", sequence: 1, arrival: { delay: -30 }, departure: { time: at("08:03") } }] }], at("07:59"));
    const { timestamp, updates } = tripUpdatesOf(new Uint8Array(message));
    expect(timestamp).toBe(at("07:59"));
    expect(updates).toEqual([
      {
        tripId: "M9_LV_0_480",
        routeId: "M9",
        startDate: "2026-12-07",
        relationship: "scheduled",
        timestamp: at("07:59"),
        delay: -90,
        stops: [{ sequence: 1, stopId: "C1_T", arrival: { time: undefined, delay: -30 }, departure: { time: at("08:03"), delay: undefined }, relationship: "scheduled" }],
      },
    ]);
  });

  it("carry an earlier stop's delay forward, and stop at a stop without data", () => {
    const late = update([stop("A_T", at("08:02"))]);
    expect(predictAt(feed, trip, 1, late, dayStart, at("08:01"))).toEqual({ kind: "predicted", arrival: 8 * 3600 + 6 * 60, departure: 8 * 3600 + 6 * 60, delay: 120 });
    const unknown = update([stop("A_T", at("08:02")), stop("C1_T", undefined, "no_data")]);
    expect(predictAt(feed, trip, 1, unknown, dayStart, at("08:01")).kind).toBe("timetable");
    expect(predictAt(feed, trip, 2, unknown, dayStart, at("08:01")).kind).toBe("timetable");
  });

  it("know a stop the vehicle has left, one it will skip, and a cancelled trip", () => {
    // Only Est is named, two minutes late: Alfa (08:02 by that delay) is behind the vehicle at 08:04.
    const ahead = update([stop("E_T", at("08:10"))]);
    expect(predictAt(feed, trip, 0, ahead, dayStart, at("08:04")).kind).toBe("passed");
    // Before the trip starts, Alfa is still ahead of the vehicle and takes Est's delay.
    expect(predictAt(feed, trip, 0, ahead, dayStart, at("07:50"))).toEqual({ kind: "predicted", arrival: 8 * 3600 + 120, departure: 8 * 3600 + 120, delay: 120 });
    expect(predictAt(feed, trip, 1, update([], { relationship: "deleted" }), dayStart, at("08:01")).kind).toBe("cancelled");
    expect(predictAt(feed, trip, 1, update([stop("C1_T", undefined, "skipped")]), dayStart, at("08:01")).kind).toBe("skipped");
    expect(predictAt(feed, trip, 1, update([], { relationship: "canceled" }), dayStart, at("08:01")).kind).toBe("cancelled");
    // A trip-wide delay and no stop named: every stop takes it.
    expect(predictAt(feed, trip, 1, update([], { delay: 180 }), dayStart, at("07:50"))).toMatchObject({ kind: "predicted", delay: 180 });
  });

  it("read every trip relationship the reference numbers, 4 being unused", () => {
    const message = tripUpdatesMessage(
      [0, 1, 2, 3, 5, 6, 7, 8].map((relationship) => ({ trip: `T${relationship}`, relationship, stops: [] })),
      at("07:59"),
    );
    expect(tripUpdatesOf(new Uint8Array(message)).updates.map((u) => `${u.tripId} ${u.relationship}`)).toEqual([
      "T0 scheduled",
      "T1 added",
      "T2 unscheduled",
      "T3 canceled",
      "T5 replacement",
      "T6 duplicated",
      "T7 deleted",
      "T8 new",
    ]);
  });

  it("place a stop by its stop_sequence, so a loop's last stop is not taken for its first", () => {
    const loop = tinyFeed();
    const index = loop.trips.findIndex((t) => t.id === "T_LOOP");
    const back: TripUpdate = {
      tripId: "T_LOOP",
      routeId: undefined,
      startDate: undefined,
      relationship: "scheduled",
      timestamp: undefined,
      delay: undefined,
      stops: [{ sequence: 30, stopId: "Q0", arrival: { time: 10 * 3600 + 10 * 60, delay: undefined }, departure: undefined, relationship: "scheduled" }],
    };
    // Back at Q0 two minutes late.
    expect(predictAt(loop, index, 3, back, 0, 9 * 3600 + 55 * 60)).toMatchObject({ kind: "predicted", arrival: 10 * 3600 + 10 * 60, delay: 120 });
    // The start at Q0 is another stop time: still ahead at 09:55, it takes the delay, not the time at the end.
    expect(predictAt(loop, index, 0, back, 0, 9 * 3600 + 55 * 60)).toMatchObject({ kind: "predicted", departure: 10 * 3600 + 120 });
  });
});

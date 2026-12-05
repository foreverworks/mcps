import type { Feed } from "./feed.js";

/**
 * What a journey planner needs from a feed, built once per feed: trip
 * patterns (the trips of one route and service that stop at the same stops in
 * the same order, sorted by departure), the patterns at each stop, and the
 * footpaths between stops near each other. Pure.
 *
 * The feed's pathways carry no traversal times and its transfers no minimum
 * times (TPBI GTFS 6.41.1), so walking times are estimated from distance:
 * see `inStationSeconds` and `streetSeconds`.
 */

export type Pattern = {
  readonly route: number;
  readonly service: number;
  readonly headsign: string;
  readonly direction: number;
  readonly stops: Int32Array;
  /** Trip indices, by departure from the first stop. */
  readonly trips: Int32Array;
};

export type Footpath = { readonly to: number; readonly seconds: number; readonly kind: "in_station" | "street" };

export type Network = {
  readonly feed: Feed;
  readonly patterns: readonly Pattern[];
  /** Per stop: the patterns calling there and the stop's position in each. */
  readonly patternsAt: readonly (readonly { readonly pattern: number; readonly position: number }[])[];
  readonly footpaths: readonly (readonly Footpath[])[];
  /** 1 for a stop some trip calls at. */
  readonly boardable: Uint8Array;
  /** Per stop: its top-level station (itself when it has no parent). */
  readonly stationOf: Int32Array;
  /** Per stop: 1 when a metro trip calls there. */
  readonly metro: Uint8Array;
};

/** The farthest anyone is sent on foot between two stops. */
export const MAX_WALK_METRES = 500;
const WALK_SPEED = 1.25; // metres a second, about 4.5 km/h
const DETOUR = 1.3; // streets are not straight lines

/** Metres between two points, on a sphere: good to a metre at a city's scale. */
export const metresBetween = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
};

/** From one platform to another inside a station: stairs, a corridor, stairs again. 90 s at the least. */
export const inStationSeconds = (metres: number): number => 90 + Math.round((metres * 1.2) / 1.2);

/** On the street, plus two minutes for each metro platform left or reached through an entrance. */
export const streetSeconds = (metres: number, metroEnds: number): number => 60 + Math.round((metres * DETOUR) / WALK_SPEED) + 120 * metroEnds;

export const networkOf = (feed: Feed): Network => {
  const { stops, trips, stopTimes, routes } = feed;
  const boardable = new Uint8Array(stops.length);
  const metro = new Uint8Array(stops.length);

  const byKey = new Map<string, { route: number; service: number; headsign: string; direction: number; stops: Int32Array; trips: number[] }>();
  trips.forEach((trip, t) => {
    if (trip.count < 2 || trip.route < 0 || trip.service < 0) return;
    const sequence = stopTimes.stop.subarray(trip.first, trip.first + trip.count);
    const isMetro = routes[trip.route]?.mode === "metro";
    for (const s of sequence) {
      boardable[s] = 1;
      if (isMetro) metro[s] = 1;
    }
    const key = `${trip.route}|${trip.service}|${sequence.join(",")}`;
    const p = byKey.get(key);
    if (p === undefined) byKey.set(key, { route: trip.route, service: trip.service, headsign: trip.headsign, direction: trip.direction, stops: Int32Array.from(sequence), trips: [t] });
    else p.trips.push(t);
  });
  const departs = (t: number): number => stopTimes.departure[trips[t]?.first ?? 0] ?? 0;
  const patterns: Pattern[] = [...byKey.values()].map((p) => ({ ...p, trips: Int32Array.from(p.trips.sort((a, b) => departs(a) - departs(b))) }));

  const patternsAt: { pattern: number; position: number }[][] = stops.map(() => []);
  patterns.forEach((p, i) => p.stops.forEach((s, position) => patternsAt[s]?.push({ pattern: i, position })));

  const stationOf = Int32Array.from(stops, (_, i) => {
    let at = i;
    for (let hops = 0; hops < 4 && (stops[at]?.parent ?? -1) >= 0; hops += 1) at = stops[at]?.parent ?? at;
    return at;
  });

  // In-station transfers the feed lists, and the ones it forbids (type 3).
  const listed = new Map<string, number | undefined>();
  const banned = new Set<string>();
  for (const t of feed.transfers) {
    if (t.from < 0 || t.to < 0) continue;
    if (t.type === 3) banned.add(`${t.from}>${t.to}`);
    else listed.set(`${t.from}>${t.to}`, t.minSeconds);
  }

  // Footpaths: every pair of boardable stops within MAX_WALK_METRES, found
  // through a grid of cells about 550 m on a side.
  const cell = 0.005;
  const grid = new Map<string, number[]>();
  const cellOf = (lat: number, lon: number): [number, number] => [Math.floor(lat / cell), Math.floor(lon / (cell * 1.4))];
  stops.forEach((s, i) => {
    if (!boardable[i]) return;
    const [a, b] = cellOf(s.lat, s.lon);
    const key = `${a},${b}`;
    const list = grid.get(key);
    if (list === undefined) grid.set(key, [i]);
    else list.push(i);
  });
  const footpaths: Footpath[][] = stops.map(() => []);
  stops.forEach((s, i) => {
    if (!boardable[i]) return;
    const [a, b] = cellOf(s.lat, s.lon);
    for (let da = -1; da <= 1; da += 1) {
      for (let db = -1; db <= 1; db += 1) {
        for (const j of grid.get(`${a + da},${b + db}`) ?? []) {
          if (j === i) continue;
          const o = stops[j];
          if (o === undefined) continue;
          const metres = metresBetween(s.lat, s.lon, o.lat, o.lon);
          const key = `${i}>${j}`;
          const sameStation = stationOf[i] === stationOf[j] && stationOf[i] !== i;
          if (listed.has(key) || (sameStation && !banned.has(key))) {
            footpaths[i]?.push({ to: j, seconds: listed.get(key) ?? inStationSeconds(metres), kind: "in_station" });
          } else if (metres <= MAX_WALK_METRES) {
            footpaths[i]?.push({ to: j, seconds: streetSeconds(metres, (metro[i] ?? 0) + (metro[j] ?? 0)), kind: "street" });
          }
        }
      }
    }
  });

  return { feed, patterns, patternsAt, footpaths, boardable, stationOf, metro };
};

/** The routes calling at any of `stopIndices`, each once. */
export const routesAt = (network: Network, stopIndices: Iterable<number>): number[] => {
  const seen = new Set<number>();
  for (const s of stopIndices) for (const { pattern } of network.patternsAt[s] ?? []) seen.add(network.patterns[pattern]?.route ?? -1);
  seen.delete(-1);
  return [...seen];
};

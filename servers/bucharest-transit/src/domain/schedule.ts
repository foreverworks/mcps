import type { Network } from "./network.js";
import type { Lane } from "./raptor.js";

/**
 * Timetable questions that need no journey planning: the next departures
 * from some stops, the first and last departure of each line and direction on
 * a day, a line's stops in order and how often it runs. Times are seconds
 * after midnight of the day asked; the lanes carry the day before (trips past
 * midnight) and the next day. Pure.
 */

export type Departure = {
  readonly stop: number;
  readonly pattern: number;
  readonly trip: number;
  readonly position: number;
  /** Seconds after the asked day's midnight. */
  readonly time: number;
};

const departureOf = (network: Network, trip: number, position: number): number => network.feed.stopTimes.departure[(network.feed.trips[trip]?.first ?? 0) + position] ?? 0;

/** Departures from `stops` between `from` and `until`, in time order. A trip's last stop is an arrival, not a departure. */
export const departuresFrom = (network: Network, stops: readonly number[], lanes: readonly Lane[], from: number, until: number, keep: (pattern: number) => boolean = () => true): Departure[] => {
  const out: Departure[] = [];
  for (const stop of stops) {
    for (const { pattern: p, position } of network.patternsAt[stop] ?? []) {
      const pattern = network.patterns[p];
      if (pattern === undefined || position === pattern.stops.length - 1 || !keep(p)) continue;
      for (const lane of lanes) {
        if (!lane.active[pattern.service]) continue;
        for (const trip of pattern.trips) {
          const time = departureOf(network, trip, position) + lane.offset;
          if (time >= from && time <= until) out.push({ stop, pattern: p, trip, position, time });
        }
      }
    }
  }
  return out.sort((a, b) => a.time - b.time);
};

export type FirstLast = { readonly route: number; readonly headsign: string; readonly stop: number; readonly first: number; readonly last: number; readonly count: number };

/** For each route and headsign calling at `stops`, the first and last departure of the service day `active`. */
export const firstAndLast = (network: Network, stops: readonly number[], active: Uint8Array): FirstLast[] => {
  const by = new Map<string, { route: number; headsign: string; stop: number; first: number; last: number; count: number }>();
  for (const stop of stops) {
    for (const { pattern: p, position } of network.patternsAt[stop] ?? []) {
      const pattern = network.patterns[p];
      if (pattern === undefined || position === pattern.stops.length - 1 || !active[pattern.service]) continue;
      for (const trip of pattern.trips) {
        const time = departureOf(network, trip, position);
        const headsign = network.feed.trips[trip]?.headsign ?? pattern.headsign;
        const key = `${pattern.route}|${headsign}|${stop}`;
        const entry = by.get(key);
        if (entry === undefined) by.set(key, { route: pattern.route, headsign, stop, first: time, last: time, count: 1 });
        else {
          entry.first = Math.min(entry.first, time);
          entry.last = Math.max(entry.last, time);
          entry.count += 1;
        }
      }
    }
  }
  return [...by.values()];
};

export type Direction = {
  readonly direction: number;
  readonly headsign: string;
  /** The stops of the pattern most trips follow. */
  readonly stops: readonly number[];
  /** Minutes from the first stop to each stop, on the first trip of that pattern. */
  readonly minutes: readonly number[];
  /** Trips that start, end or stop elsewhere: their headsign and how many. */
  readonly variants: readonly { readonly headsign: string; readonly stops: number; readonly trips: number }[];
};

/** A route's directions, each with its main pattern's stops in order. */
export const directionsOf = (network: Network, route: number): Direction[] => {
  const patterns = network.patterns.map((p, i) => ({ p, i })).filter(({ p }) => p.route === route);
  const directions = [...new Set(patterns.map(({ p }) => p.direction))].sort();
  return directions.map((direction) => {
    const own = patterns.filter(({ p }) => p.direction === direction);
    // Patterns that are the same stops on another service count together.
    const bySequence = new Map<string, { stops: Int32Array; headsign: string; trips: number; sample: number }>();
    for (const { p } of own) {
      const key = p.stops.join(",");
      const entry = bySequence.get(key);
      if (entry === undefined) bySequence.set(key, { stops: p.stops, headsign: p.headsign, trips: p.trips.length, sample: p.trips[0] ?? 0 });
      else entry.trips += p.trips.length;
    }
    const ranked = [...bySequence.values()].sort((a, b) => b.trips - a.trips);
    const main = ranked[0];
    const first = departureOf(network, main?.sample ?? 0, 0);
    return {
      direction,
      headsign: main?.headsign ?? "",
      stops: [...(main?.stops ?? [])],
      minutes: [...(main?.stops ?? [])].map((_, k) => Math.round((departureOf(network, main?.sample ?? 0, k) - first) / 60)),
      variants: ranked.slice(1).map((v) => ({ headsign: v.headsign, stops: v.stops.length, trips: v.trips })),
    };
  });
};

export type Band = { readonly name: string; readonly from: number; readonly to: number };

/** The parts of a day people plan around. */
export const BANDS: readonly Band[] = [
  { name: "early (05:00-07:00)", from: 5 * 3600, to: 7 * 3600 },
  { name: "morning peak (07:00-10:00)", from: 7 * 3600, to: 10 * 3600 },
  { name: "midday (10:00-16:00)", from: 10 * 3600, to: 16 * 3600 },
  { name: "evening peak (16:00-19:00)", from: 16 * 3600, to: 19 * 3600 },
  { name: "evening (19:00-22:00)", from: 19 * 3600, to: 22 * 3600 },
  { name: "late (22:00-01:00)", from: 22 * 3600, to: 25 * 3600 },
  { name: "night (01:00-05:00)", from: 25 * 3600, to: 29 * 3600 },
];

export type Headway = { readonly band: string; readonly departures: number; readonly typicalMinutes: number | undefined; readonly minMinutes: number | undefined; readonly maxMinutes: number | undefined };

/** How often a direction runs from `stop` on the service day `active`: per band, the median gap between departures. */
export const headwaysAt = (network: Network, route: number, direction: number, stop: number, active: Uint8Array): { readonly first: number | undefined; readonly last: number | undefined; readonly bands: readonly Headway[] } => {
  const times: number[] = [];
  for (const { pattern: p, position } of network.patternsAt[stop] ?? []) {
    const pattern = network.patterns[p];
    if (pattern === undefined || pattern.route !== route || pattern.direction !== direction || !active[pattern.service] || position === pattern.stops.length - 1) continue;
    for (const trip of pattern.trips) times.push(departureOf(network, trip, position));
  }
  times.sort((a, b) => a - b);
  const bands = BANDS.map((band) => {
    const inBand = times.filter((t) => t >= band.from && t < band.to);
    const gaps = inBand.slice(1).map((t, k) => (t - (inBand[k] ?? t)) / 60).sort((a, b) => a - b);
    const median = gaps.length === 0 ? undefined : Math.round(gaps[Math.floor(gaps.length / 2)] ?? 0);
    return { band: band.name, departures: inBand.length, typicalMinutes: median, minMinutes: gaps.length === 0 ? undefined : Math.round(gaps[0] ?? 0), maxMinutes: gaps.length === 0 ? undefined : Math.round(gaps.at(-1) ?? 0) };
  });
  return { first: times[0], last: times.at(-1), bands: bands.filter((b) => b.departures > 0) };
};

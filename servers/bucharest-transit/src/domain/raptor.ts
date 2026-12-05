import type { Network } from "./network.js";

/**
 * Journey planning with RAPTOR (Delling, Pajor and Werneck, "Round-Based
 * Public Transit Routing", 2012): round k finds the earliest arrival at every
 * stop with k vehicles, scanning each trip pattern once from the earliest
 * stop improved in the round before, then walking the footpaths from every
 * stop a vehicle reached. The answer is the Pareto set of arrival time against
 * number of vehicles. Pure.
 *
 * Times are seconds after midnight of the query's service day. Trips of the
 * day before that run past midnight (GTFS writes 24:30 as 88200) and trips of
 * the next day are scanned too, shifted by a day: these are the lanes.
 */

export type Endpoint = { readonly stop: number; readonly seconds: number };

export type Lane = { readonly offset: number; readonly active: Uint8Array };

export type Query = {
  readonly lanes: readonly Lane[];
  readonly departAt: number;
  readonly origins: readonly Endpoint[];
  readonly targets: readonly Endpoint[];
  readonly maxRides: number;
  readonly metroOnly: boolean;
  /** Seconds between stepping off one vehicle and boarding another at the same stop. */
  readonly changeSeconds: number;
};

export type RideLeg = {
  readonly kind: "ride";
  readonly pattern: number;
  readonly trip: number;
  /** The lane's shift: -86400 for a trip of the day before, 86400 for one of the next day. */
  readonly offset: number;
  readonly from: number;
  readonly to: number;
  readonly departs: number;
  readonly arrives: number;
};

export type WalkLeg = { readonly kind: "walk"; readonly from: number; readonly to: number; readonly seconds: number; readonly footpath: "in_station" | "street" };

export type Leg = RideLeg | WalkLeg;

export type Journey = {
  readonly legs: readonly Leg[];
  readonly origin: Endpoint;
  readonly target: Endpoint;
  /** When to leave the origin: the first vehicle's departure less every walk before it. */
  readonly departs: number;
  readonly arrives: number;
  readonly rides: number;
};

type Parent =
  | { readonly kind: "origin" }
  | { readonly kind: "walk"; readonly from: number; readonly seconds: number; readonly footpath: "in_station" | "street" }
  | { readonly kind: "ride"; readonly pattern: number; readonly trip: number; readonly offset: number; readonly from: number; readonly to: number };

export const search = (network: Network, query: Query): readonly Journey[] => {
  const { feed, patterns, patternsAt, footpaths } = network;
  const { stopTimes, trips } = feed;
  const n = feed.stops.length;
  const rounds = query.maxRides;
  const labels: Float64Array[] = [new Float64Array(n).fill(Infinity)];
  const parents: Map<number, Parent>[] = [new Map()];
  const best = new Float64Array(n).fill(Infinity);
  const egress = new Map(query.targets.map((t) => [t.stop, t.seconds]));
  let bound = Infinity;
  const reach = (k: number, stop: number, time: number, parent: Parent): boolean => {
    const labelK = labels[k];
    if (labelK === undefined || time >= (best[stop] ?? Infinity) || time >= bound) return false;
    labelK[stop] = time;
    best[stop] = time;
    parents[k]?.set(stop, parent);
    const e = egress.get(stop);
    if (e !== undefined) bound = Math.min(bound, time + e);
    return true;
  };
  const walkable = (kind: "in_station" | "street"): boolean => !query.metroOnly || kind === "in_station";

  let marked = new Set<number>();
  for (const o of query.origins) if (reach(0, o.stop, query.departAt + o.seconds, { kind: "origin" })) marked.add(o.stop);
  for (const s of [...marked]) {
    for (const f of footpaths[s] ?? []) {
      if (walkable(f.kind) && reach(0, f.to, (labels[0]?.[s] ?? Infinity) + f.seconds, { kind: "walk", from: s, seconds: f.seconds, footpath: f.kind })) marked.add(f.to);
    }
  }

  const departure = (trip: number, position: number): number => stopTimes.departure[(trips[trip]?.first ?? 0) + position] ?? 0;
  const arrival = (trip: number, position: number): number => stopTimes.arrival[(trips[trip]?.first ?? 0) + position] ?? 0;

  /** The first trip of the pattern leaving `position` at or after `time`, over every lane. */
  const earliest = (p: number, position: number, time: number): { trip: number; offset: number; departs: number } | undefined => {
    const pattern = patterns[p];
    if (pattern === undefined) return undefined;
    let found: { trip: number; offset: number; departs: number } | undefined;
    for (const lane of query.lanes) {
      if (!lane.active[pattern.service]) continue;
      let lo = 0;
      let hi = pattern.trips.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (departure(pattern.trips[mid] ?? 0, position) + lane.offset >= time) hi = mid;
        else lo = mid + 1;
      }
      if (lo < pattern.trips.length) {
        const trip = pattern.trips[lo] ?? 0;
        const departs = departure(trip, position) + lane.offset;
        if (found === undefined || departs < found.departs) found = { trip, offset: lane.offset, departs };
      }
    }
    return found;
  };

  for (let k = 1; k <= rounds && marked.size > 0; k += 1) {
    const previous = labels[k - 1] ?? new Float64Array(n).fill(Infinity);
    const previousParents = parents[k - 1] ?? new Map<number, Parent>();
    labels.push(Float64Array.from(previous));
    parents.push(new Map());

    const queue = new Map<number, number>();
    for (const s of marked) {
      for (const { pattern, position } of patternsAt[s] ?? []) {
        if (query.metroOnly && feed.routes[patterns[pattern]?.route ?? -1]?.mode !== "metro") continue;
        const at = queue.get(pattern);
        if (at === undefined || position < at) queue.set(pattern, position);
      }
    }

    const rode = new Set<number>();
    for (const [p, start] of queue) {
      const stops = patterns[p]?.stops;
      if (stops === undefined) continue;
      let current: { trip: number; offset: number; from: number } | undefined;
      for (let i = start; i < stops.length; i += 1) {
        const s = stops[i] ?? 0;
        if (current !== undefined) {
          const arrives = arrival(current.trip, i) + current.offset;
          if (reach(k, s, arrives, { kind: "ride", pattern: p, trip: current.trip, offset: current.offset, from: current.from, to: i })) rode.add(s);
        }
        const ready = previous[s] ?? Infinity;
        if (ready === Infinity || i === stops.length - 1) continue;
        const need = ready + (previousParents.get(s)?.kind === "ride" ? query.changeSeconds : 0);
        if (current !== undefined && departure(current.trip, i) + current.offset <= need) continue;
        const next = earliest(p, i, need);
        if (next !== undefined && (current === undefined || next.departs < departure(current.trip, i) + current.offset)) current = { trip: next.trip, offset: next.offset, from: i };
      }
    }

    const walked = new Set<number>();
    for (const s of rode) {
      for (const f of footpaths[s] ?? []) {
        if (walkable(f.kind) && reach(k, f.to, (labels[k]?.[s] ?? Infinity) + f.seconds, { kind: "walk", from: s, seconds: f.seconds, footpath: f.kind })) walked.add(f.to);
      }
    }
    marked = new Set([...rode, ...walked]);
  }

  /** A journey back from a target label: walks within a round, a ride steps back one round to its boarding stop. */
  const unwind = (round: number, target: Endpoint, arrives: number): Journey | undefined => {
    const legs: Leg[] = [];
    let stop = target.stop;
    let k = round;
    for (let guard = 0; guard < 4 * (rounds + 2); guard += 1) {
      while (k > 0 && !parents[k]?.has(stop)) k -= 1;
      const parent = parents[k]?.get(stop);
      if (parent === undefined) return undefined;
      if (parent.kind === "origin") {
        const origin = query.origins.find((o) => o.stop === stop) ?? { stop, seconds: 0 };
        const firstRide = legs.find((l): l is RideLeg => l.kind === "ride");
        let walkBefore = 0;
        for (const l of legs) {
          if (l.kind === "ride") break;
          walkBefore += l.seconds;
        }
        const departs = firstRide === undefined ? query.departAt : firstRide.departs - walkBefore - origin.seconds;
        return { legs, origin, target, departs, arrives, rides: legs.filter((l) => l.kind === "ride").length };
      }
      if (parent.kind === "walk") {
        legs.unshift({ kind: "walk", from: parent.from, to: stop, seconds: parent.seconds, footpath: parent.footpath });
        stop = parent.from;
        continue;
      }
      legs.unshift({
        kind: "ride",
        pattern: parent.pattern,
        trip: parent.trip,
        offset: parent.offset,
        from: parent.from,
        to: parent.to,
        departs: departure(parent.trip, parent.from) + parent.offset,
        arrives: arrival(parent.trip, parent.to) + parent.offset,
      });
      stop = patterns[parent.pattern]?.stops[parent.from] ?? -1;
      k -= 1;
    }
    return undefined;
  };

  // The Pareto set: for each number of vehicles, the earliest arrival, kept when it beats every answer with fewer.
  const journeys: Journey[] = [];
  let bestSoFar = Infinity;
  for (let k = 0; k < labels.length; k += 1) {
    let arrive = Infinity;
    let target: Endpoint | undefined;
    for (const t of query.targets) {
      const time = (labels[k]?.[t.stop] ?? Infinity) + t.seconds;
      if (time < arrive) {
        arrive = time;
        target = t;
      }
    }
    if (target === undefined || arrive >= bestSoFar) continue;
    bestSoFar = arrive;
    const journey = unwind(k, target, arrive);
    if (journey !== undefined) journeys.push(journey);
  }
  return journeys;
};

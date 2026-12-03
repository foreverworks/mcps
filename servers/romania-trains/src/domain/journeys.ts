import { addDays } from "@foreverworks/mcp-kit";

import type { Network } from "./network.js";
import { DAY, runsOn, type Train } from "./timetable.js";

/**
 * Journeys between two places on a day, direct or with changes, across every
 * operator: the Connection Scan Algorithm (Dibbelt, Pajor, Strasser, Wagner,
 * 2013) over the day's connections, one hop between two consecutive stops of
 * a train that runs. Times are seconds after midnight of the day asked. Pure.
 */

/** A train on one day: the unit a passenger boards. */
export type Trip = { readonly train: Train; readonly originDate: string; /** The origin date's midnight, in seconds after the day asked's. */ readonly offset: number };

type Connection = {
  readonly trip: number;
  /** Index of the stop it leaves, in the train's stops; it arrives at the next one. */
  readonly index: number;
  readonly from: string;
  readonly to: string;
  readonly dep: number;
  readonly arr: number;
};

export type DayConnections = { readonly date: string; readonly trips: readonly Trip[]; readonly connections: readonly Connection[] };

/** Trips that left up to two days before, so a night train is boarded after midnight; and trips of the next day, for an overnight change. */
const ORIGIN_DAYS = [-2, -1, 0, 1] as const;

export const connectionsOf = (network: Network, date: string): DayConnections => {
  const trips: Trip[] = [];
  const connections: Connection[] = [];
  for (const shift of ORIGIN_DAYS) {
    const originDate = addDays(date, shift);
    for (const train of network.trains) {
      if (!runsOn(train, originDate)) continue;
      const trip = trips.length;
      const offset = shift * DAY;
      trips.push({ train, originDate, offset });
      for (let i = 0; i + 1 < train.stops.length; i += 1) {
        const a = train.stops[i];
        const b = train.stops[i + 1];
        if (a?.departure === undefined || b?.arrival === undefined) continue;
        const dep = offset + a.departure;
        if (dep < 0 || dep >= 2 * DAY) continue;
        connections.push({ trip, index: i, from: a.code, to: b.code, dep, arr: offset + b.arrival });
      }
    }
  }
  connections.sort((x, y) => x.dep - y.dep || x.arr - y.arr);
  return { date, trips, connections };
};

/** One train ridden from one stop to another. */
export type Leg = { readonly trip: Trip; readonly fromIndex: number; readonly toIndex: number; readonly dep: number; readonly arr: number };

export type Journey = { readonly legs: readonly Leg[]; readonly dep: number; readonly arr: number; readonly changes: number };

export type JourneyQuery = {
  readonly origins: ReadonlySet<string>;
  readonly targets: ReadonlySet<string>;
  /** Leave at or after this second. */
  readonly after: number;
  /** Seconds needed between arriving on one train and leaving on another. */
  readonly transfer: number;
  readonly maxChanges: number;
};

const firstAtOrAfter = (connections: readonly Connection[], t: number): number => {
  let lo = 0;
  let hi = connections.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((connections[mid]?.dep ?? Infinity) < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

type Reached = { readonly trip: number; readonly enter: number; readonly exit: number; readonly changes: number; readonly arr: number };

/** The journey that arrives first, leaving at or after `after`; undefined when none does within the connections held. */
export const earliestArrival = (day: DayConnections, q: JourneyQuery): Journey | undefined => {
  const { connections, trips } = day;
  const ready = new Map<string, number>();
  for (const o of q.origins) ready.set(o, q.after);
  const boarded = new Map<number, { readonly enter: number; readonly changes: number }>();
  const reached = new Map<string, Reached>();
  let best = Infinity;
  let bestAt: string | undefined;
  for (let i = firstAtOrAfter(connections, q.after); i < connections.length; i += 1) {
    const c = connections[i] as Connection;
    if (c.dep >= best) break;
    let on = boarded.get(c.trip);
    if (on === undefined) {
      const r = ready.get(c.from);
      if (r === undefined || r > c.dep) continue;
      const changes = q.origins.has(c.from) ? 0 : (reached.get(c.from)?.changes ?? 0) + 1;
      if (changes > q.maxChanges) continue;
      on = { enter: i, changes };
      boarded.set(c.trip, on);
    }
    if (q.origins.has(c.to)) continue;
    const prev = reached.get(c.to);
    if (prev !== undefined && prev.arr <= c.arr) continue;
    reached.set(c.to, { trip: c.trip, enter: on.enter, exit: i, changes: on.changes, arr: c.arr });
    ready.set(c.to, c.arr + q.transfer);
    if (q.targets.has(c.to) && c.arr < best) {
      best = c.arr;
      bestAt = c.to;
    }
  }
  if (bestAt === undefined) return undefined;
  const legs: Leg[] = [];
  for (let at: string = bestAt, guard = 0; !q.origins.has(at) && guard < 64; guard += 1) {
    const r = reached.get(at);
    if (r === undefined) return undefined;
    const enter = connections[r.enter] as Connection;
    const exit = connections[r.exit] as Connection;
    legs.unshift({ trip: trips[r.trip] as Trip, fromIndex: enter.index, toIndex: exit.index + 1, dep: enter.dep, arr: exit.arr });
    at = enter.from;
  }
  const first = legs[0];
  const last = legs[legs.length - 1];
  if (first === undefined || last === undefined) return undefined;
  return { legs, dep: first.dep, arr: last.arr, changes: legs.length - 1 };
};

/** Whether `a` is no better than `b` in any way and worse in one: leaves no later, arrives no earlier, changes no less. */
const dominated = (a: Journey, b: Journey): boolean =>
  b.dep >= a.dep && b.arr <= a.arr && b.changes <= a.changes && (b.dep > a.dep || b.arr < a.arr || b.changes < a.changes);

const keyOf = (j: Journey): string => j.legs.map((l) => `${l.trip.train.operator.id}:${l.trip.train.number}:${l.trip.originDate}:${l.fromIndex}-${l.toIndex}`).join("|");

/**
 * Journeys leaving on the day from `after` on, sorted by departure: each
 * earliest arrival from a moving start, direct trains searched on their own
 * too, any journey another beats on every count dropped, and none longer
 * than a day.
 */
export const journeysOf = (day: DayConnections, q: JourneyQuery, limit: number): readonly Journey[] => {
  const found = new Map<string, Journey>();
  const sweep = (maxChanges: number): void => {
    let after = q.after;
    for (let n = 0; n < limit * 4 && after < DAY; n += 1) {
      const j = earliestArrival(day, { ...q, after, maxChanges });
      if (j === undefined || j.dep >= DAY) return;
      // A journey of more than a day waits a night somewhere on the way: no one asks for that.
      if (j.arr - j.dep <= DAY) found.set(keyOf(j), j);
      after = j.dep + 60;
    }
  };
  // The scan keeps one arrival per station, so a cap on changes can hide a journey that a lower cap finds: sweep each level.
  for (let level = q.maxChanges; level >= 0; level -= 1) sweep(level);
  const all = [...found.values()];
  return all
    .filter((j) => !all.some((k) => k !== j && dominated(j, k)))
    .sort((a, b) => a.dep - b.dep || a.arr - b.arr)
    .slice(0, limit);
};

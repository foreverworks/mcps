import { fareOf } from "../../domain/fares.js";
import { fail, inputError, notFound } from "../../domain/errors.js";
import { search, type Journey, type Query, type RideLeg } from "../../domain/raptor.js";
import type { Deps, Loaded } from "../ports.js";
import { checkedDate, lanesFor, lineOut, sourceOf, stamp, startOf, todayOf, type Where, whereOf } from "./common.js";
import { type Live, liveFor, liveSourceOf, predictionOf } from "./live.js";

/** Seconds between stepping off and boarding at the same stop. */
const CHANGE_SECONDS = 60;
/** How far before an arrival time a journey is looked for. */
const ARRIVE_BY_WINDOW = 4 * 3600;

type Args = {
  from: string;
  to: string;
  date?: string | undefined;
  depart_at?: string | undefined;
  arrive_by?: string | undefined;
  modes: "all" | "metro";
  max_transfers: number;
  limit: number;
};

const signature = (j: Journey): string => j.legs.map((l) => (l.kind === "ride" ? `r${l.trip}@${l.offset}:${l.from}-${l.to}` : `w${l.from}-${l.to}`)).join("|");

/** A journey beaten by another on departure, arrival and number of vehicles is left out. */
const undominated = (list: readonly Journey[]): Journey[] => {
  const unique = [...new Map(list.map((j) => [signature(j), j])).values()];
  return unique.filter((j) => !unique.some((o) => o !== j && o.departs >= j.departs && o.arrives <= j.arrives && o.rides <= j.rides && (o.departs > j.departs || o.arrives < j.arrives || o.rides < j.rides)));
};

export const route = async (deps: Deps, a: Args): Promise<Record<string, unknown>> => {
  if (a.depart_at !== undefined && a.arrive_by !== undefined) fail(inputError("give depart_at or arrive_by, not both"));
  const loaded = await deps.feed.loaded();
  const date = checkedDate(deps, loaded, a.date);
  const from = whereOf(loaded, a.from, "from");
  const to = whereOf(loaded, a.to, "to");
  const targets = new Set(to.endpoints.map((e) => e.stop));
  if (from.endpoints.some((e) => targets.has(e.stop)) && from.point === undefined && to.point === undefined) fail(inputError(`"${a.from}" and "${a.to}" are the same place`));

  const base: Omit<Query, "departAt"> = {
    lanes: lanesFor(loaded, date),
    origins: from.endpoints,
    targets: to.endpoints,
    maxRides: a.max_transfers + 1,
    metroOnly: a.modes === "metro",
    changeSeconds: CHANGE_SECONDS,
  };
  const run = (departAt: number): readonly Journey[] => search(loaded.network, { ...base, departAt });

  let found: Journey[] = [];
  let note: string | undefined;
  if (a.arrive_by !== undefined) {
    const by = startOf(deps, date, a.arrive_by);
    const arrives = (t: number): number => Math.min(...run(t).map((j) => j.arrives));
    // The latest departure that still arrives in time: earliest arrival only grows with the departure time.
    let lo = by - ARRIVE_BY_WINDOW;
    let hi = by;
    if (arrives(lo) > by) fail(notFound(`no journey from ${from.name} to ${to.name} arrives by ${stamp(date, by)} when leaving after ${stamp(date, lo)}`));
    while (hi - lo > 60) {
      const mid = Math.floor((lo + hi) / 2 / 60) * 60;
      if (arrives(mid) <= by) lo = mid;
      else hi = mid;
    }
    for (let t = lo, runs = 0; runs < a.limit * 3 && found.length < a.limit * 2; runs += 1) {
      const js = run(t).filter((j) => j.arrives <= by);
      found.push(...js);
      t = Math.min(t, ...js.map((j) => j.departs)) - 10 * 60;
      if (t < by - ARRIVE_BY_WINDOW) break;
    }
    found = undominated(found).sort((x, y) => y.departs - x.departs || x.arrives - y.arrives).slice(0, a.limit);
  } else {
    let t = startOf(deps, date, a.depart_at);
    for (let runs = 0; runs < a.limit + 2; runs += 1) {
      const js = run(t);
      if (js.length === 0) break;
      found.push(...js);
      t = Math.min(...js.map((j) => j.departs)) + 60;
    }
    found = undominated(found).sort((x, y) => x.arrives - y.arrives || x.departs - y.departs).slice(0, a.limit);
    const first = found[0];
    if (first !== undefined && first.departs >= 86_400 && date === (a.date ?? todayOf(deps))) note = `nothing leaves before midnight that gets there; these are the first journeys of ${stamp(date, first.departs).slice(0, 10)}`;
  }
  if (found.length === 0) fail(notFound(`no journey from ${from.name} to ${to.name} with at most ${a.max_transfers} transfers${a.modes === "metro" ? " by metro" : ""} in the next day`));
  const live = await liveFor(deps, date, Math.min(...found.map((j) => j.departs)), Math.max(...found.map((j) => j.departs)));

  return {
    from: describeWhere(from),
    to: describeWhere(to),
    journeys: found.map((j) => journeyOut(deps, loaded, live, date, j, to)),
    ...(note === undefined ? {} : { note }),
    walking: "walking times are estimates from distance: the feed has no times for its walkways and transfers",
    times: `journeys are planned on the timetable; the first ride of each carries its live prediction where there is one (predicted_departs, predicted_arrives): ${liveSourceOf(live)}`,
    source: sourceOf(loaded),
  };
};

const describeWhere = (w: Where): Record<string, unknown> => ({ name: w.name, ...(w.places.length > 0 ? { places: w.places.map((p) => p.id) } : {}), ...(w.point ? { point: w.point } : {}) });

/** The live state of a journey's first ride: its predicted departure and arrival, or why there is none. */
const firstRideLive = (deps: Deps, loaded: Loaded, live: Live, date: string, leg: RideLeg): Record<string, unknown> => {
  const board = predictionOf(deps, loaded, live, date, leg.trip, leg.from, leg.offset);
  if (board === undefined) return {};
  switch (board.kind) {
    case "cancelled":
      return { live: "cancelled: the operator has called this trip off, take the next journey" };
    case "skipped":
      return { live: "this trip will not stop where you board it: take the next journey" };
    case "passed":
      return { live: "this vehicle has already left the stop: take the next journey" };
    case "timetable":
      return { live: "timetable only: the live feed has no prediction for this trip" };
    case "predicted": {
      const alight = predictionOf(deps, loaded, live, date, leg.trip, leg.to, leg.offset);
      return {
        live: "predicted",
        predicted_departs: stamp(date, board.departure),
        ...(alight?.kind === "predicted" ? { predicted_arrives: stamp(date, alight.arrival) } : {}),
        delay_minutes: Math.round(board.delay / 60),
      };
    }
  }
};

const journeyOut = (deps: Deps, loaded: Loaded, live: Live, date: string, j: Journey, to: Where): Record<string, unknown> => {
  const { feed, network } = loaded;
  const stopName = (s: number): string => feed.stops[s]?.name ?? "";
  const legs: Record<string, unknown>[] = [];
  let walkSeconds = 0;
  let clockAt = j.departs;
  if (j.origin.seconds > 0) {
    legs.push({ kind: "walk", to: stopName(j.origin.stop), minutes: Math.ceil(j.origin.seconds / 60), where: "on the street, from the point given" });
    walkSeconds += j.origin.seconds;
    clockAt += j.origin.seconds;
  }
  const rides: { network: string; departs: number; arrives: number }[] = [];
  for (const leg of j.legs) {
    if (leg.kind === "walk") {
      legs.push({ kind: "walk", from: stopName(leg.from), to: stopName(leg.to), minutes: Math.ceil(leg.seconds / 60), where: leg.footpath === "in_station" ? "inside the station" : "on the street" });
      walkSeconds += leg.seconds;
      clockAt += leg.seconds;
      continue;
    }
    const pattern = network.patterns[leg.pattern];
    const route = feed.routes[pattern?.route ?? -1];
    const stops = [...(pattern?.stops.subarray(leg.from, leg.to + 1) ?? [])];
    const board = feed.stops[stops[0] ?? -1];
    const alight = feed.stops[stops.at(-1) ?? -1];
    legs.push({
      kind: "ride",
      ...(route === undefined ? {} : lineOut(loaded, route)),
      towards: feed.trips[leg.trip]?.headsign || pattern?.headsign,
      from: board?.name,
      ...(board?.platformCode ? { from_platform: board.platformCode } : {}),
      to: alight?.name,
      departs: stamp(date, leg.departs),
      arrives: stamp(date, leg.arrives),
      minutes: Math.round((leg.arrives - leg.departs) / 60),
      wait_minutes: Math.max(0, Math.round((leg.departs - clockAt) / 60)),
      stops: stops.length - 1,
      via: stops.slice(1, -1).map(stopName),
      ...(rides.length === 0 ? firstRideLive(deps, loaded, live, date, leg) : {}),
    });
    clockAt = leg.arrives;
    if (route !== undefined) rides.push({ network: feed.fares.routeNetworks.get(route.id) ?? (route.network === "metro" ? "metro_network" : "surface_network"), departs: leg.departs, arrives: leg.arrives });
  }
  if (j.target.seconds > 0) {
    legs.push({ kind: "walk", from: stopName(j.target.stop), minutes: Math.ceil(j.target.seconds / 60), where: "on the street, to the point given" });
    walkSeconds += j.target.seconds;
  }
  const fare = fareOf(feed.fares, rides);
  // Where to leave the station at the end: its entrances, when the journey ends in the metro.
  const last = j.legs.at(-1);
  const endStop = last === undefined ? -1 : last.kind === "ride" ? (network.patterns[last.pattern]?.stops[last.to] ?? -1) : last.to;
  const endStation = feed.stops[endStop]?.parent ?? -1;
  const exitStations = new Set([endStation, ...to.places.filter((p) => p.stations.includes(endStation)).flatMap((p) => p.stations)]);
  const allExits = network.metro[endStop] ? feed.stops.filter((s) => s.kind === "entrance" && exitStations.has(s.parent)) : [];
  // In a station with two halls, the exits of the hall the train arrives at, when their names say which hall they serve.
  const hall = feed.stops[endStop]?.name ?? "";
  const ofHall = allExits.filter((s) => hall !== "" && s.name.includes(hall));
  const exits = [...new Map((ofHall.length > 0 ? ofHall : allExits).map((s) => [`${s.name}|${s.desc}`, { name: s.name, ...(s.desc ? { street: s.desc } : {}) }])).values()];
  return {
    departs: stamp(date, j.departs),
    arrives: stamp(date, j.arrives),
    minutes: Math.round((j.arrives - j.departs) / 60),
    transfers: Math.max(0, j.rides - 1),
    walk_minutes: Math.ceil(walkSeconds / 60),
    legs,
    ...(exits.length > 0 ? { exits } : {}),
    ...(fare === undefined
      ? {}
      : {
          fare: {
            total: fare.total,
            currency: fare.currency,
            tickets: fare.tickets.map((t) => ({ product: t.product, amount: t.amount, rides: t.rides, ...(t.validMinutes === undefined ? {} : { valid_minutes: t.validMinutes }), media: t.media })),
            source: `fares v2 of TPBI GTFS feed ${feed.info.version}`,
          },
        }),
  };
};

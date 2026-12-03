import { boardOf, type BoardKind } from "../../domain/board.js";
import { fail, inputError, notFound } from "../../domain/errors.js";
import { connectionsOf, type DayConnections, journeysOf } from "../../domain/journeys.js";
import { type Network, searchStations } from "../../domain/network.js";
import { DAY, localTime, nextRuns, runsOn, type Train, trainKey, weekdaysOf } from "../../domain/timetable.js";
import type { Deps } from "../ports.js";
import { checkedDate, coverageOf, SOURCE, startOf, stationOut, stationsFor, todayOf, trainOut } from "./common.js";

export const health = async (deps: Deps) => {
  const loaded = await deps.timetables.loaded();
  const coverage = coverageOf(loaded);
  return {
    ok: true as const,
    source: SOURCE,
    today: todayOf(deps),
    covers: coverage,
    operators: [...new Set(loaded.timetables.map((t) => t.operator.name))].length,
    trains: loaded.network.trains.length,
    stations: loaded.network.stations.size,
    checked_at: new Date(loaded.checkedAt).toISOString(),
    ...(loaded.failures.length > 0 ? { failures: loaded.failures.map((f) => ({ operator: f.operator.name, file: f.resource, message: f.message })) } : {}),
    ...(loaded.stale !== undefined ? { warning: loaded.stale } : {}),
  };
};

export const operators = async (deps: Deps) => {
  const loaded = await deps.timetables.loaded();
  const ids = [...new Set(loaded.timetables.map((t) => t.operator.id))];
  return {
    ok: true as const,
    operators: ids.map((id) => {
      const mine = loaded.timetables.filter((t) => t.operator.id === id);
      const operator = mine[0]?.operator;
      return {
        id,
        name: operator?.name ?? id,
        timetables: mine.map((t) => ({ valid_from: t.validFrom, valid_to: t.validTo, exported_on: t.exportedOn, trains: t.trains.length, file: t.resourceUrl })),
        licence: operator?.licence ?? "",
        ...(operator?.licenceUrl !== undefined ? { licence_url: operator.licenceUrl } : {}),
        dataset: operator?.datasetUrl ?? "",
      };
    }),
    skipped: loaded.skipped.map((s) => ({ id: s.operator.id, name: s.operator.name, reason: s.reason })),
    attribution: "Timetables: Informatică Feroviară S.A. (Infofer), published on data.gov.ro under each dataset's licence",
    source: SOURCE,
  };
};

export const findStation = async (deps: Deps, a: { readonly query: string; readonly limit: number }) => {
  const { network } = await deps.timetables.loaded();
  const found = searchStations(network, a.query);
  return { ok: true as const, query: a.query, stations: found.slice(0, a.limit).map((s) => ({ ...stationOut(s), trains: s.trains })), count: found.length };
};

const MAX_BOARD = 200;

export const stationBoard = async (
  deps: Deps,
  a: { readonly station: string; readonly date: string | undefined; readonly kind: BoardKind; readonly from_time: string | undefined; readonly limit: number; readonly operator: string | undefined },
) => {
  const loaded = await deps.timetables.loaded();
  const date = checkedDate(deps, loaded, a.date);
  const stations = stationsFor(loaded.network, a.station, "station");
  const from = startOf(deps, date, a.from_time);
  const op = a.operator?.trim().toLowerCase();
  const entries = boardOf(loaded.network, stations, date, a.kind, from, DAY).filter(
    (e) => op === undefined || op === "" || e.train.operator.id.toLowerCase() === op || e.train.operator.name.toLowerCase().includes(op),
  );
  const limit = Math.min(a.limit, MAX_BOARD);
  return {
    ok: true as const,
    stations: stations.map(stationOut),
    date,
    kind: a.kind,
    from: localTime(date, from),
    trains: entries.slice(0, limit).map((e) => {
      const stop = e.train.stops[e.index];
      return {
        time: localTime(date, e.time),
        ...trainOut(e.train),
        ...(stations.length > 1 ? { station: e.station.name } : {}),
        ...(a.kind === "departures" && stop?.arrival !== undefined ? { arrives: localTime(e.originDate, stop.arrival) } : {}),
        ...(a.kind === "arrivals" && stop?.departure !== undefined ? { leaves: localTime(e.originDate, stop.departure) } : {}),
      };
    }),
    count: entries.length,
    ...(entries.length > limit ? { more: `${entries.length - limit} more: call again with from_time after the last one shown` } : {}),
    source: SOURCE,
  };
};

/** The day's connections, built once per network and date: a journey search reads them several times. */
const dayCache = new WeakMap<Network, Map<string, DayConnections>>();
const connectionsFor = (network: Network, date: string): DayConnections => {
  const byDate = dayCache.get(network) ?? new Map<string, DayConnections>();
  dayCache.set(network, byDate);
  const hit = byDate.get(date);
  if (hit !== undefined) return hit;
  const built = connectionsOf(network, date);
  if (byDate.size >= 8) byDate.delete(byDate.keys().next().value ?? "");
  byDate.set(date, built);
  return built;
};

export const journeys = async (
  deps: Deps,
  a: {
    readonly from: string;
    readonly to: string;
    readonly date: string | undefined;
    readonly after: string | undefined;
    readonly max_changes: number;
    readonly min_transfer_minutes: number;
    readonly limit: number;
  },
) => {
  const loaded = await deps.timetables.loaded();
  const date = checkedDate(deps, loaded, a.date);
  const origins = stationsFor(loaded.network, a.from, "from");
  const targets = stationsFor(loaded.network, a.to, "to");
  const originCodes = new Set(origins.map((s) => s.code));
  if (targets.some((t) => originCodes.has(t.code))) fail(inputError("from and to name the same station"));
  const after = startOf(deps, date, a.after);
  const found = journeysOf(
    connectionsFor(loaded.network, date),
    { origins: originCodes, targets: new Set(targets.map((s) => s.code)), after, transfer: a.min_transfer_minutes * 60, maxChanges: a.max_changes },
    a.limit,
  );
  return {
    ok: true as const,
    from: origins.map(stationOut),
    to: targets.map(stationOut),
    date,
    after: localTime(date, after),
    journeys: found.map((j) => ({
      departs: localTime(date, j.dep),
      arrives: localTime(date, j.arr),
      duration_minutes: Math.round((j.arr - j.dep) / 60),
      changes: j.changes,
      operators: [...new Set(j.legs.map((l) => l.trip.train.operator.name))],
      legs: j.legs.map((l) => {
        const t = l.trip.train;
        return {
          train: t.number,
          category: t.category,
          operator: t.operator.name,
          from: t.stops[l.fromIndex]?.name ?? "",
          departs: localTime(date, l.dep),
          to: t.stops[l.toIndex]?.name ?? "",
          arrives: localTime(date, l.arr),
          stops: l.toIndex - l.fromIndex - 1,
          km: Math.round(((t.stops[l.toIndex]?.metres ?? 0) - (t.stops[l.fromIndex]?.metres ?? 0)) / 100) / 10,
          train_from: t.stops[0]?.name ?? "",
          train_to: t.stops.at(-1)?.name ?? "",
        };
      }),
    })),
    ...(found.length === 0 ? { note: `no journey found leaving on ${date} after ${localTime(date, after).slice(11)} with at most ${a.max_changes} change(s); try another time, more changes, or a nearby station` } : {}),
    source: SOURCE,
  };
};

const trainsNumbered = (network: Network, number: string): readonly Train[] => network.byNumber.get(trainKey(number)) ?? [];

export const train = async (deps: Deps, a: { readonly number: string; readonly date: string | undefined }) => {
  const loaded = await deps.timetables.loaded();
  const date = checkedDate(deps, loaded, a.date);
  const all = trainsNumbered(loaded.network, a.number);
  if (all.length === 0) fail(notFound(`no train numbered ${a.number} in the timetables published; numbers are as on the ticket, without the category (1741, not IR 1741)`));
  // The version in force on the date; else the nearest one.
  const inForce = all.filter((t) => t.validFrom <= date && date <= t.validTo);
  const versions = inForce.length > 0 ? inForce : [...all].sort((x, y) => x.validFrom.localeCompare(y.validFrom));
  return {
    ok: true as const,
    date,
    trains: versions.map((t) => ({
      ...trainOut(t),
      runs_on_date: runsOn(t, date),
      next_runs: nextRuns(t, date, 7),
      valid_from: t.validFrom,
      valid_to: t.validTo,
      calendar:
        t.calendar === undefined
          ? [{ from: t.validFrom, to: t.validTo, weekdays: weekdaysOf(0b111_1111) }]
          : t.calendar.map((r) => ({ from: r.from, to: r.to, weekdays: weekdaysOf(r.weekdays) })),
      km: Math.round((t.stops.at(-1)?.metres ?? 0) / 100) / 10,
      stops: t.stops.map((s) => ({
        code: s.code,
        name: s.name,
        ...(s.arrival !== undefined ? { arrives: localTime(date, s.arrival).slice(11), arrives_day: Math.floor(s.arrival / DAY) } : {}),
        ...(s.departure !== undefined ? { departs: localTime(date, s.departure).slice(11), departs_day: Math.floor(s.departure / DAY) } : {}),
        km: Math.round(s.metres / 100) / 10,
      })),
    })),
    note: "Stop times are the train's own: day 0 is the day it leaves its first station, day 1 the next.",
    source: SOURCE,
  };
};

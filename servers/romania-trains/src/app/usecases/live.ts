import { fail, inputError } from "../../domain/errors.js";
import { trainKey } from "../../domain/timetable.js";
import type { Deps, LiveTrain } from "../ports.js";
import { todayOf, trainOut } from "./common.js";

export const LIVE_SOURCE =
  "Infofer's public live map (mersultrenurilor.infofer.ro), unofficial for this server: delays as the map shows them, positions estimated from traffic control reports";

const NO_LIVE =
  "no live data: the train is not on Infofer's live map now. It may not have left yet, may have arrived, or may not be reported; this is not proof that it is cancelled.";

/**
 * Trains running now, from Infofer's live map, each joined to its timetable
 * by number for its operator and route.
 */
export const liveTrains = async (deps: Deps, a: { readonly numbers: readonly string[] | undefined; readonly min_delay_minutes: number | undefined; readonly limit: number }) => {
  if (a.numbers !== undefined && a.min_delay_minutes !== undefined) fail(inputError("min_delay_minutes filters the list of every train; leave it out when asking for numbers"));
  // The join to the timetable is a bonus: a live answer never waits for the first download of every timetable.
  const snapshot = await deps.live.snapshot();
  const loaded = deps.timetables.peek();
  if (loaded === undefined) void deps.timetables.loaded().catch(() => undefined);
  const today = todayOf(deps);
  const timetabled = (t: LiveTrain) => {
    const versions = loaded?.network.byNumber.get(trainKey(t.number)) ?? [];
    const day = t.date ?? today;
    return versions.find((v) => v.validFrom <= day && day <= v.validTo) ?? versions[0];
  };
  const out = (t: LiveTrain) => {
    const known = timetabled(t);
    return {
      number: trainKey(t.number),
      ...(t.category !== undefined ? { category: t.category } : {}),
      ...(known !== undefined ? { operator: known.operator.name, from: trainOut(known).from, to: trainOut(known).to } : {}),
      ...(t.delayMinutes !== undefined ? { delay_minutes: t.delayMinutes } : {}),
      ...(t.said !== undefined ? { map_says: t.said } : {}),
      ...(t.position !== undefined ? { position: { ...t.position, ...(t.bearing !== undefined ? { bearing: t.bearing } : {}) } } : {}),
      ...(t.reportKind !== undefined ? { position_is: t.reportKind } : {}),
      ...(t.reportedAt !== undefined ? { last_report: t.reportedAt } : {}),
      ...(t.date !== undefined ? { running_date: t.date } : {}),
    };
  };
  const fetchedAt = new Date(snapshot.fetchedAt).toISOString();
  const common = {
    fetched_at: fetchedAt,
    running_now: snapshot.trains.length,
    caveat: "Unofficial and estimated: no platforms, no cancellations. A train absent from the map has no live data; that does not mean it is cancelled.",
    source: LIVE_SOURCE,
  };
  if (a.numbers !== undefined && a.numbers.length > 0) {
    const byKey = new Map(snapshot.trains.map((t) => [trainKey(t.number), t]));
    const asked = [...new Set(a.numbers.map(trainKey))];
    const found = asked.flatMap((k) => {
      const t = byKey.get(k);
      return t === undefined ? [] : [out(t)];
    });
    const absent = asked.filter((k) => !byKey.has(k));
    return {
      ok: true as const,
      trains: found,
      ...(absent.length > 0 ? { no_live_data: absent.map((number) => ({ number, note: NO_LIVE })) } : {}),
      ...common,
    };
  }
  const min = a.min_delay_minutes;
  const chosen = snapshot.trains
    .filter((t) => min === undefined || (t.delayMinutes !== undefined && t.delayMinutes >= min))
    .sort((x, y) => (y.delayMinutes ?? -Infinity) - (x.delayMinutes ?? -Infinity) || x.number.localeCompare(y.number));
  return {
    ok: true as const,
    trains: chosen.slice(0, a.limit).map(out),
    ...(chosen.length > a.limit ? { more: `${chosen.length - a.limit} more; most delayed first` } : {}),
    ...common,
  };
};

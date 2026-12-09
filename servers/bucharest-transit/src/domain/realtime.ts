import type { Feed } from "./feed.js";

/**
 * Live predictions laid over the timetable, as the GTFS-Realtime reference
 * tells a consumer to read trip updates: a stop the update names takes its
 * predicted time; a stop after it, with none of its own, takes the delay of
 * the last stop before it that has one; a stop before every stop the update
 * names has been served already when the first named stop's delay puts it in
 * the past (feeds drop the stops a vehicle has left), else it takes that
 * delay too. Times are seconds after the start of the trip's service
 * day, as GTFS writes them. Pure.
 */

/** One stop's predicted arrival or departure: an absolute time (POSIX seconds), a delay against the timetable (seconds), or both. */
export type StopTimeEvent = { readonly time: number | undefined; readonly delay: number | undefined };

export type StopTimeUpdate = {
  readonly sequence: number | undefined;
  readonly stopId: string | undefined;
  readonly arrival: StopTimeEvent | undefined;
  readonly departure: StopTimeEvent | undefined;
  /** GTFS-RT ScheduleRelationship of a stop: the vehicle stops, passes it by, or the feed has nothing to say about it. */
  readonly relationship: "scheduled" | "skipped" | "no_data" | "unscheduled";
};

export type TripUpdate = {
  readonly tripId: string;
  readonly routeId: string | undefined;
  /** The service day the trip belongs to, YYYY-MM-DD; undefined when the feed leaves it out. */
  readonly startDate: string | undefined;
  readonly relationship: "scheduled" | "added" | "unscheduled" | "canceled" | "replacement" | "duplicated" | "deleted" | "new";
  /** POSIX seconds of the measurement behind the update. */
  readonly timestamp: number | undefined;
  /** A delay for the whole trip, for stops no update covers. */
  readonly delay: number | undefined;
  readonly stops: readonly StopTimeUpdate[];
};

export type Prediction =
  /** Seconds after the service day's start; `delay` is departure less the timetable's, in seconds. */
  | { readonly kind: "predicted"; readonly arrival: number; readonly departure: number; readonly delay: number }
  /** The update says nothing about this stop: the timetable's time stands. */
  | { readonly kind: "timetable" }
  | { readonly kind: "skipped" }
  | { readonly kind: "cancelled" }
  /** The vehicle has left this stop already. */
  | { readonly kind: "passed" };

/** A stop before the first one updated counts as served once its projected time is this far in the past. */
const PASSED_SLACK = 60;

/**
 * The prediction for one stop of one trip (`position` in the trip's stop
 * times). `dayStart` is the POSIX second of the trip's service day start
 * (noon less twelve hours, local time), `now` the current POSIX second.
 * Stops are matched by stop_sequence, the reference's preferred key, and by
 * stop_id in order only when the update gives no sequence or one the trip
 * does not have; a looping trip that calls at its first stop again at the end
 * is told apart by the sequence.
 */
export const predictAt = (feed: Feed, trip: number, position: number, update: TripUpdate, dayStart: number, now: number): Prediction => {
  if (update.relationship === "canceled" || update.relationship === "deleted") return { kind: "cancelled" };
  const t = feed.trips[trip];
  if (t === undefined) return { kind: "timetable" };
  const { stop, arrival, departure, sequence } = feed.stopTimes;
  const stopIdAt = (k: number): string => feed.stops[stop[t.first + k] ?? -1]?.id ?? "";
  const scheduled = (k: number): { arrival: number; departure: number } => ({ arrival: arrival[t.first + k] ?? 0, departure: departure[t.first + k] ?? 0 });

  const matched: { position: number; update: StopTimeUpdate }[] = [];
  let cursor = 0;
  for (const u of update.stops) {
    let position = -1;
    if (u.sequence !== undefined) {
      for (let k = 0; k < t.count; k += 1) {
        if (sequence[t.first + k] === u.sequence && (u.stopId === undefined || stopIdAt(k) === u.stopId)) {
          position = k;
          break;
        }
      }
    }
    if (position === -1 && u.stopId !== undefined) {
      for (let k = cursor; k < t.count; k += 1) {
        if (stopIdAt(k) === u.stopId) {
          position = k;
          break;
        }
      }
    }
    if (position === -1) continue;
    matched.push({ position, update: u });
    cursor = position + 1;
  }

  const at = (event: StopTimeEvent | undefined, timetable: number): number | undefined =>
    event?.time !== undefined ? event.time - dayStart : event?.delay !== undefined ? timetable + event.delay : undefined;
  /** The predicted arrival and departure at a matched stop, when it has either. */
  const timesOf = (m: { position: number; update: StopTimeUpdate }): { arrival: number; departure: number } | undefined => {
    const s = scheduled(m.position);
    const arr = at(m.update.arrival, s.arrival);
    const dep = at(m.update.departure, s.departure);
    if (arr === undefined && dep === undefined) return undefined;
    const a = arr ?? dep ?? 0;
    return { arrival: a, departure: Math.max(a, dep ?? a) };
  };
  const shifted = (delay: number): Prediction => {
    const s = scheduled(position);
    return { kind: "predicted", arrival: s.arrival + delay, departure: s.departure + delay, delay };
  };

  const own = matched.find((m) => m.position === position);
  if (own !== undefined) {
    if (own.update.relationship === "skipped") return { kind: "skipped" };
    if (own.update.relationship === "no_data") return { kind: "timetable" };
    const times = timesOf(own);
    if (times !== undefined) return { kind: "predicted", ...times, delay: times.departure - scheduled(position).departure };
  }
  // The nearest stop before this one with a prediction lends its delay; a stop without data stops it.
  for (let i = matched.length - 1; i >= 0; i -= 1) {
    const m = matched[i];
    if (m === undefined || m.position >= position || m.update.relationship === "skipped") continue;
    if (m.update.relationship === "no_data") return { kind: "timetable" };
    const times = timesOf(m);
    if (times !== undefined) return shifted(times.departure - scheduled(m.position).departure);
  }
  // Before every stop the update names: behind the vehicle, or still ahead of a vehicle that has not reached it yet.
  const firstUpdated = matched.find((m) => m.position > position && m.update.relationship !== "skipped");
  if (firstUpdated !== undefined) {
    const times = timesOf(firstUpdated);
    if (firstUpdated.update.relationship === "no_data" || times === undefined) return { kind: "timetable" };
    const delay = times.departure - scheduled(firstUpdated.position).departure;
    return dayStart + scheduled(position).departure + delay < now - PASSED_SLACK ? { kind: "passed" } : shifted(delay);
  }
  return update.delay === undefined ? { kind: "timetable" } : shifted(update.delay);
};

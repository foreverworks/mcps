import { addDays } from "@foreverworks/mcp-kit";

import { asAppError } from "../../domain/errors.js";
import { type Prediction, predictAt } from "../../domain/realtime.js";
import type { Deps, Loaded, TripUpdatesSnapshot } from "../ports.js";
import { stamp } from "./common.js";

/**
 * The live trip updates, as the timetable tools use them: read only when the
 * times asked are near now, and never in the way. When they cannot be read,
 * the answer is the timetable's and says so.
 */

/** A vehicle running late is looked for this long before the window asked. */
export const LOOKBACK_SECONDS = 30 * 60;
/** Live predictions are read for windows that start within this of now. */
const NEAR_SECONDS = 2 * 3600;
/** An update without a service day belongs to the trip whose time is this close to now. */
const UNDATED_SECONDS = 6 * 3600;
/**
 * A feed whose header is older than this is not used: predictions that old
 * are worse than the timetable. TPBI's header was under a minute old when
 * read in December 2026, and the server itself reads at most once a minute.
 */
export const STALE_SECONDS = 5 * 60;

/** The UTC offset of `timeZone` at `epochMs`, in seconds. */
const offsetSeconds = (timeZone: string, epochMs: number): number => {
  const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" }).formatToParts(new Date(epochMs)).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  return m === null ? 0 : (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60);
};

/** Day starts already worked out, by zone and date: a departures answer asks for the same two or three many times. */
const dayStarts = new Map<string, number>();

/** The POSIX second GTFS counts a service day's times from: local noon less twelve hours, which is midnight except on the nights clocks change. */
export const dayStartOf = (timeZone: string, date: string): number => {
  const key = `${timeZone}|${date}`;
  const known = dayStarts.get(key);
  if (known !== undefined) return known;
  const noon = Date.parse(`${date}T12:00:00Z`);
  const start = noon / 1000 - offsetSeconds(timeZone, noon) - 43_200;
  if (dayStarts.size > 1000) dayStarts.clear();
  dayStarts.set(key, start);
  return start;
};

export type Live = { readonly snapshot: TripUpdatesSnapshot | undefined; readonly why: string | undefined };

/** The trip updates for a window of `date` (seconds after its midnight), or why the answer is the timetable's alone. */
export const liveFor = async (deps: Deps, date: string, from: number, until: number): Promise<Live> => {
  const start = dayStartOf(deps.timeZone, date);
  const now = deps.now() / 1000;
  if (start + from > now + NEAR_SECONDS || start + until < now - LOOKBACK_SECONDS) {
    return { snapshot: undefined, why: "live predictions are read only for the next two hours: every time here is the timetable's" };
  }
  try {
    const snapshot = await deps.tripUpdates.snapshot();
    const age = snapshot.feedTimestamp === undefined ? undefined : now - snapshot.feedTimestamp;
    if (age !== undefined && age > STALE_SECONDS) {
      return { snapshot: undefined, why: `the live trip updates were last refreshed ${Math.round(age / 60)} minutes ago, too long to trust: every time here is the timetable's` };
    }
    return { snapshot, why: undefined };
  } catch (thrown) {
    return { snapshot: undefined, why: `${asAppError(thrown)?.message ?? `the live trip updates could not be read: ${String(thrown)}`}: every time here is the timetable's` };
  }
};

/**
 * The prediction for one stop of a trip, `offset` the shift of the trip's
 * service day from `date` in seconds (-86400 for a trip of the day before);
 * undefined when nothing live was read. Times in the result are seconds
 * after `date`'s start, like the timetable's.
 */
export const predictionOf = (deps: Deps, loaded: Loaded, live: Live, date: string, trip: number, position: number, offset: number): Prediction | undefined => {
  if (live.snapshot === undefined) return undefined;
  const t = loaded.feed.trips[trip];
  const list = live.snapshot.trips.get(t?.id ?? "") ?? [];
  const serviceDate = addDays(date, Math.round(offset / 86_400));
  const dayStart = dayStartOf(deps.timeZone, serviceDate);
  const now = deps.now() / 1000;
  const scheduled = loaded.feed.stopTimes.departure[(t?.first ?? 0) + position] ?? 0;
  const update = list.find((u) => u.startDate === serviceDate) ?? list.find((u) => u.startDate === undefined && Math.abs(dayStart + scheduled - now) < UNDATED_SECONDS);
  if (update === undefined) return { kind: "timetable" };
  const p = predictAt(loaded.feed, trip, position, update, dayStart, now);
  return p.kind === "predicted" ? { ...p, arrival: p.arrival + offset, departure: p.departure + offset } : p;
};

/** How a time reads in an answer: the time to plan with, which kind it is, and the timetable's beside a prediction. */
export const timeOut = (date: string, scheduled: number, predicted: number | undefined, delay: number | undefined): Record<string, unknown> =>
  predicted === undefined
    ? { time: stamp(date, scheduled), time_is: "scheduled" }
    : { time: stamp(date, predicted), time_is: "predicted", scheduled: stamp(date, scheduled), delay_minutes: Math.round((delay ?? 0) / 60) };

/** A sentence for the lines answered from the timetable alone because the live feed carries none of their trips now. */
export const uncoveredNote = (loaded: Loaded, live: Live, routes: readonly number[]): string | undefined => {
  if (live.snapshot === undefined) return undefined;
  const names = [...new Set(routes.filter((r) => !live.snapshot?.routes.has(loaded.feed.routes[r]?.id ?? "")).map((r) => loaded.feed.routes[r]?.shortName ?? ""))].filter((n) => n !== "");
  if (names.length === 0) return undefined;
  return `the live feed carries no trip of ${names.join(", ")} at the moment, so ${names.length === 1 ? "its times are" : "their times are"} the timetable's`;
};

export const liveSourceOf = (live: Live): string =>
  live.snapshot === undefined
    ? (live.why ?? "the timetable's times")
    : `predicted times from the transport authority's GTFS-Realtime trip updates, read at ${new Date(live.snapshot.fetchedAt).toISOString()} (at most once a minute), where they have one; every other time is the timetable's`;

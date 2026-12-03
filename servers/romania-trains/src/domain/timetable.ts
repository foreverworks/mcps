import { addDays, weekdayOf } from "@foreverworks/mcp-kit";

/**
 * The timetable as this server holds it: what Infofer's yearly XML says, cut
 * down to what a passenger sees. Times are seconds after midnight of the day
 * the train leaves its first station (its origin date), so a stop after
 * midnight is past 86400. Pure data, no I/O.
 */

export const DAY = 86_400;

/** A station where the train lets passengers on or off. */
export type Stop = {
  readonly code: string;
  readonly name: string;
  /** Seconds after the origin date's midnight; absent at the first station. */
  readonly arrival: number | undefined;
  /** Seconds after the origin date's midnight; absent at the last station. */
  readonly departure: number | undefined;
  /** Metres from the first station. */
  readonly metres: number;
};

/** One range of a train's calendar: the days from `from` to `to` (inclusive) whose weekday is in `weekdays`. */
export type CalendarRange = {
  readonly from: string;
  readonly to: string;
  /** Bit 0 Monday to bit 6 Sunday. */
  readonly weekdays: number;
};

export type Operator = {
  /** The data.gov.ro dataset's name, stable across years. */
  readonly id: string;
  readonly name: string;
  readonly licence: string;
  readonly licenceUrl: string | undefined;
  readonly datasetUrl: string;
};

export type Train = {
  readonly number: string;
  /** IC, IR, IR-N, R, R-E, R-M ... as Infofer publishes it. */
  readonly category: string;
  readonly operator: Operator;
  readonly stops: readonly Stop[];
  /** Absent: every day of the timetable's validity. */
  readonly calendar: readonly CalendarRange[] | undefined;
  readonly validFrom: string;
  readonly validTo: string;
};

/** One operator's timetable for one timetable year. */
export type Timetable = {
  readonly operator: Operator;
  readonly validFrom: string;
  readonly validTo: string;
  readonly exportedOn: string | undefined;
  readonly resourceName: string;
  readonly resourceUrl: string;
  readonly trains: readonly Train[];
};

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** Monday 0 to Sunday 6. */
const weekdayIndex = (date: string): number => (weekdayOf(date) + 6) % 7;

/** Whether the train leaves its first station on `date`. */
export const runsOn = (train: Train, date: string): boolean => {
  if (date < train.validFrom || date > train.validTo) return false;
  if (train.calendar === undefined) return true;
  const bit = 1 << weekdayIndex(date);
  return train.calendar.some((r) => r.from <= date && date <= r.to && (r.weekdays & bit) !== 0);
};

/** The weekday names a range's bits stand for. */
export const weekdaysOf = (bits: number): readonly string[] => WEEKDAYS.filter((_, i) => (bits & (1 << i)) !== 0);

/** "YYYY-MM-DDTHH:MM", local time, for `seconds` after midnight of `date` (negative or past a day allowed). */
export const localTime = (date: string, seconds: number): string => {
  const days = Math.floor(seconds / DAY);
  const rest = seconds - days * DAY;
  const hh = String(Math.floor(rest / 3600)).padStart(2, "0");
  const mm = String(Math.floor((rest % 3600) / 60)).padStart(2, "0");
  return `${addDays(date, days)}T${hh}:${mm}`;
};

/** "HH:MM" to seconds after midnight; undefined when it is not one. */
export const secondsOfClock = (clock: string): number | undefined => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(clock.trim());
  if (m === null) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 3600 + min * 60 : undefined;
};

/** Up to `count` dates from `from` (included) on which the train runs, within `days` days. */
export const nextRuns = (train: Train, from: string, count: number, days = 400): readonly string[] => {
  const out: string[] = [];
  for (let i = 0; i < days && out.length < count; i += 1) {
    const d = addDays(from, i);
    if (d > train.validTo) break;
    if (runsOn(train, d)) out.push(d);
  }
  return out;
};

/** Train numbers are compared without leading zeros: Infofer's map writes 01641 for the timetable's 1641. */
export const trainKey = (number: string): string => number.trim().toUpperCase().replace(/^0+(?=.)/, "");

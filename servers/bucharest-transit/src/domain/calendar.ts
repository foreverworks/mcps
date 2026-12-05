import { addDays, daysBetween } from "@foreverworks/mcp-kit";

import type { Feed, Service } from "./feed.js";

/**
 * Service days. A GTFS trip runs on the days its service runs: weekdays
 * between two dates (calendar.txt), plus or minus single dates
 * (calendar_dates.txt). The Bucharest feed names its services the way the
 * operators do: LV is Monday to Friday (luni-vineri), S Saturday, D Sunday,
 * SD the weekend, V Friday. Pure.
 */

/** 0 is Monday, 6 Sunday. */
export const weekdayIndex = (date: string): number => {
  const [y, m, d] = date.split("-").map(Number);
  return (new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)).getUTCDay() + 6) % 7;
};

export const runsOn = (service: Service, date: string): boolean => {
  if (service.removed.has(date)) return false;
  if (service.added.has(date)) return true;
  return service.start !== "" && service.start <= date && date <= service.end && service.weekdays[weekdayIndex(date)] === true;
};

/** One flag per service: does it run on `date`. */
export const activeOn = (feed: Feed, date: string): Uint8Array => Uint8Array.from(feed.services, (s) => (runsOn(s, date) ? 1 : 0));

export type Validity = { readonly from: string; readonly to: string; readonly daysLeft: number };

/** The days the feed covers and how many are left after `today` (negative once it has expired). */
export const validityOf = (feed: Feed, today: string): Validity => ({ from: feed.info.start, to: feed.info.end, daysLeft: feed.info.end === "" ? 0 : daysBetween(today, feed.info.end) });

export const dayBefore = (date: string): string => addDays(date, -1);
export const dayAfter = (date: string): string => addDays(date, 1);

/** The day types people ask about, each as the next date of that kind on or after `from`. */
export const dayTypes = (from: string): readonly { readonly name: "weekday" | "saturday" | "sunday"; readonly date: string }[] => {
  const next = (weekday: number): string => addDays(from, (weekday - weekdayIndex(from) + 7) % 7);
  return [
    { name: "weekday", date: weekdayIndex(from) <= 4 ? from : next(0) },
    { name: "saturday", date: next(5) },
    { name: "sunday", date: next(6) },
  ];
};

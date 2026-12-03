import { addDays } from "@foreverworks/mcp-kit";

import type { Network, Station } from "./network.js";
import { DAY, runsOn, type Train } from "./timetable.js";

/**
 * A station's departures or arrivals on a day: every train that stops there
 * at a time on that day, including trains that left their first station the
 * day before or the one before that. Pure.
 */

export type BoardKind = "departures" | "arrivals";

export type BoardEntry = {
  readonly train: Train;
  readonly index: number;
  /** The train's origin date. */
  readonly originDate: string;
  /** Seconds after midnight of the day asked. */
  readonly time: number;
  readonly station: Station;
};

/** Trains are at most this many days from their first station (the longest runs overnight once). */
const ORIGIN_DAYS_BACK = 2;

export const boardOf = (network: Network, stations: readonly Station[], date: string, kind: BoardKind, fromSecond: number, toSecond: number): readonly BoardEntry[] => {
  const out: BoardEntry[] = [];
  for (const station of stations) {
    for (const { train, index } of network.calls.get(station.code) ?? []) {
      const stop = train.stops[index];
      const at = kind === "departures" ? stop?.departure : stop?.arrival;
      if (at === undefined) continue;
      for (let back = 0; back <= ORIGIN_DAYS_BACK; back += 1) {
        const time = at - back * DAY;
        if (time < fromSecond || time >= toSecond) continue;
        const originDate = addDays(date, -back);
        if (runsOn(train, originDate)) out.push({ train, index, originDate, time, station });
      }
    }
  }
  return out.sort((a, b) => a.time - b.time || a.train.number.localeCompare(b.train.number));
};

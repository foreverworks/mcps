import type { Network } from "../domain/network.js";
import type { Operator, Timetable } from "../domain/timetable.js";

/** An operator's dataset that has no timetable for the current year, and why it was left out. */
export type Skipped = { readonly operator: Operator; readonly reason: string };

/** A timetable file that could not be read; the others still answer. */
export type Failure = { readonly operator: Operator; readonly resource: string; readonly message: string };

/** What the catalogue held at the last look, read and indexed. */
export type Loaded = {
  readonly network: Network;
  readonly timetables: readonly Timetable[];
  readonly skipped: readonly Skipped[];
  readonly failures: readonly Failure[];
  /** Epoch ms of the catalogue read this answers from. */
  readonly checkedAt: number;
  /** Set when a refresh failed and an older load answers instead. */
  readonly stale?: string;
};

/** Infofer's timetables as data.gov.ro publishes them. */
export type TimetablePort = {
  /** The current load: fetched on first use, then checked again for new files every few hours. */
  readonly loaded: () => Promise<Loaded>;
  /** The last load, if there is one, without fetching anything. */
  readonly peek: () => Loaded | undefined;
};

/** A train on Infofer's live map: running now, with its delay and an estimated position. */
export type LiveTrain = {
  /** As the map writes it, leading zeros and all. */
  readonly number: string;
  readonly category: string | undefined;
  /** Positive late, negative early; undefined when the map's words could not be read. */
  readonly delayMinutes: number | undefined;
  /** The map's own words for the delay. */
  readonly said: string | undefined;
  /** Where the map puts the train; absent when its block carries no coordinates. */
  readonly position: { readonly latitude: number; readonly longitude: number } | undefined;
  readonly bearing: number | undefined;
  /** The map's note on where the position comes from. */
  readonly report: string | undefined;
  /** gps: the train's own last GPS fix; reported: a report by railway staff; estimated: computed from traffic control reports. */
  readonly reportKind: "gps" | "estimated" | "reported" | undefined;
  /** HH:MM, Bucharest, of the last report. */
  readonly reportedAt: string | undefined;
  /** The train's running date, as the map links it. */
  readonly date: string | undefined;
};

export type LiveSnapshot = { readonly fetchedAt: number; readonly trains: readonly LiveTrain[] };

/** Infofer's live map: every train running now. */
export type LivePort = {
  /** The current snapshot, read again at most once a minute. */
  readonly snapshot: () => Promise<LiveSnapshot>;
};

export type Deps = {
  readonly timetables: TimetablePort;
  readonly live: LivePort;
  readonly now: () => number;
  /** Romania's calendar: dates and times are Bucharest's. */
  readonly timeZone: string;
};

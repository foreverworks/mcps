import { addDays, isIsoDate } from "@foreverworks/mcp-kit";

import { activeOn, dayAfter, dayBefore } from "../../domain/calendar.js";
import { fail, inputError, notFound } from "../../domain/errors.js";
import type { Route } from "../../domain/feed.js";
import { MAX_WALK_METRES, metresBetween, streetSeconds } from "../../domain/network.js";
import { type Place, resolvePlace } from "../../domain/places.js";
import type { Endpoint, Lane } from "../../domain/raptor.js";
import type { Deps, Loaded } from "../ports.js";

/** The calendar date in `timeZone` at `epochMs`, YYYY-MM-DD. */
export const dateIn = (timeZone: string, epochMs: number): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(epochMs));

/** Seconds after midnight in `timeZone` at `epochMs`. */
export const clockIn = (timeZone: string, epochMs: number): number => {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(epochMs));
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return part("hour") * 3600 + part("minute") * 60 + part("second");
};

export const todayOf = (deps: Deps): string => dateIn(deps.timeZone, deps.now());

/** "08:05" or "8:05" to seconds; undefined for anything else. */
export const secondsOfClock = (text: string): number | undefined => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (m === null || Number(m[1]) > 23 || Number(m[2]) > 59) return undefined;
  return Number(m[1]) * 3600 + Number(m[2]) * 60;
};

/** Seconds after midnight of `date` as local date and time, YYYY-MM-DDTHH:MM; 25:10 is 01:10 the next day. */
export const stamp = (date: string, seconds: number): string => {
  const days = Math.floor(seconds / 86_400);
  const rest = seconds - days * 86_400;
  const hh = String(Math.floor(rest / 3600)).padStart(2, "0");
  const mm = String(Math.floor((rest % 3600) / 60)).padStart(2, "0");
  return `${days === 0 ? date : addDays(date, days)}T${hh}:${mm}`;
};

/** Seconds after midnight as HH:MM, with "+1" for the small hours of the next day. */
export const clock = (seconds: number): string => {
  const days = Math.floor(seconds / 86_400);
  const rest = seconds - days * 86_400;
  return `${String(Math.floor(rest / 3600)).padStart(2, "0")}:${String(Math.floor((rest % 3600) / 60)).padStart(2, "0")}${days > 0 ? ` (+${days} day)` : ""}`;
};

/** A date argument, default today, inside the feed's calendar. */
export const checkedDate = (deps: Deps, loaded: Loaded, date: string | undefined): string => {
  const d = date?.trim() || todayOf(deps);
  if (!isIsoDate(d)) fail(inputError(`date must be a calendar date, YYYY-MM-DD, not "${date ?? ""}"`));
  const { start, end } = loaded.feed.info;
  if ((start !== "" && d < start) || (end !== "" && d > end)) fail(notFound(`the timetable in use (feed ${loaded.feed.info.version}) covers ${start} to ${end}; ${d} is outside it`));
  return d;
};

/** The second of the day to start from: the time given, else now when the date is today, else `fallback`. */
export const startOf = (deps: Deps, date: string, time: string | undefined, fallback = 0): number => {
  if (time !== undefined && time.trim() !== "") return secondsOfClock(time) ?? fail(inputError(`time must be HH:MM, 24-hour, not "${time}"`));
  if (date !== todayOf(deps)) return fallback;
  const now = clockIn(deps.timeZone, deps.now());
  return now - (now % 60);
};

/** The service days a day's questions touch: the day before (trips past midnight), the day, the next day. */
export const lanesFor = (loaded: Loaded, date: string): Lane[] => [
  { offset: -86_400, active: activeOn(loaded.feed, dayBefore(date)) },
  { offset: 0, active: activeOn(loaded.feed, date) },
  { offset: 86_400, active: activeOn(loaded.feed, dayAfter(date)) },
];

export type Where = {
  /** What the argument resolved to, for the answer. */
  readonly name: string;
  readonly places: readonly Place[];
  /** Stops to start from or arrive at, with the walk to or from them. */
  readonly endpoints: readonly Endpoint[];
  readonly point: { readonly lat: number; readonly lon: number } | undefined;
};

const COORDINATES = /^\s*(-?\d{1,2}\.\d+)\s*[,; ]\s*(-?\d{1,3}\.\d+)\s*$/;

/** A place argument: a name, an id from find_station, or "latitude,longitude" (then every stop within a walk). */
export const whereOf = (loaded: Loaded, text: string, role: string): Where => {
  const m = COORDINATES.exec(text);
  if (m !== null) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    const { stops } = loaded.feed;
    const endpoints: Endpoint[] = [];
    stops.forEach((s, i) => {
      if (!loaded.network.boardable[i]) return;
      const metres = metresBetween(lat, lon, s.lat, s.lon);
      if (metres <= MAX_WALK_METRES * 1.6) endpoints.push({ stop: i, seconds: streetSeconds(metres, loaded.network.metro[i] ?? 0) });
    });
    if (endpoints.length === 0) fail(notFound(`no stop is within ${Math.round(MAX_WALK_METRES * 1.6)} m of ${lat}, ${lon} (${role})`));
    return { name: `${lat}, ${lon}`, places: [], endpoints, point: { lat, lon } };
  }
  const r = resolvePlace(loaded.places, text);
  switch (r.kind) {
    case "none":
      return fail(inputError(`no stop or station matches ${role} "${text}"; find_station searches by part of a name, without diacritics if you like`));
    case "ambiguous":
      return fail(
        inputError(
          `${role} "${text}" matches several places far apart; name one by its id: ${r.candidates.map((p) => `${p.name}${p.detail ? ` (${p.detail})` : ""} = ${p.id}`).join("; ")}`,
        ),
      );
    case "found":
      return { name: r.name, places: r.places, endpoints: [...new Set(r.places.flatMap((p) => p.stops))].map((stop) => ({ stop, seconds: 0 })), point: undefined };
  }
};

export const operatorOf = (loaded: Loaded, route: Route): string => loaded.feed.agencies.find((a) => a.id === route.agency)?.name ?? route.agency;

export const lineOut = (loaded: Loaded, route: Route): { line: string; mode: string; operator: string } => ({ line: route.shortName, mode: route.mode, operator: operatorOf(loaded, route) });

/** Line names in a stable order: metro first, then by number. */
export const lineNames = (loaded: Loaded, routes: readonly number[]): string[] =>
  routes
    .map((r) => loaded.feed.routes[r])
    .filter((r) => r !== undefined)
    .sort((a, b) => (a.mode === "metro" ? 0 : 1) - (b.mode === "metro" ? 0 : 1) || a.shortName.localeCompare(b.shortName, "en", { numeric: true }))
    .map((r) => r.shortName);

export const placeOut = (loaded: Loaded, p: Place): Record<string, unknown> => ({
  id: p.id,
  name: p.name,
  kind: p.kind,
  lines: lineNames(loaded, p.routes),
  ...(p.detail ? { street: p.detail } : {}),
  lat: Number(p.lat.toFixed(6)),
  lon: Number(p.lon.toFixed(6)),
});

/** The routes a line argument names: its short name as on the vehicle, "M2", "336", "1"; case and spaces ignored. */
export const routeFor = (loaded: Loaded, text: string): number => {
  const key = text.trim().toLowerCase().replace(/^metro(u)?\s*/, "m").replace(/\s+/g, "");
  const index = loaded.feed.routes.findIndex((r) => r.shortName.toLowerCase().replace(/\s+/g, "") === key);
  if (index < 0) fail(notFound(`no line is called "${text}"; metro lines are M1 to M5, surface lines go by their number`));
  return index;
};

export const sourceOf = (loaded: Loaded): string =>
  `TPBI GTFS feed ${loaded.feed.info.version} (${loaded.feed.info.start} to ${loaded.feed.info.end}), published by ${loaded.feed.info.publisher || "the transport authority"} for ADTPBI`;

import { isIsoDate } from "@foreverworks/mcp-kit";

import { fail, inputError, notFound } from "../../domain/errors.js";
import { type Network, resolveStation, type Station } from "../../domain/network.js";
import { secondsOfClock, type Train } from "../../domain/timetable.js";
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

/** The days the loaded timetables cover, first and last. */
export const coverageOf = (loaded: Loaded): { readonly from: string; readonly to: string } => ({
  from: loaded.timetables.map((t) => t.validFrom).sort()[0] ?? "",
  to: loaded.timetables.map((t) => t.validTo).sort().at(-1) ?? "",
});

/** A date argument, default today, inside what the timetables cover. */
export const checkedDate = (deps: Deps, loaded: Loaded, date: string | undefined): string => {
  const d = date?.trim() ?? todayOf(deps);
  if (!isIsoDate(d)) fail(inputError(`date must be a calendar date, YYYY-MM-DD, not "${date ?? ""}"`));
  const { from, to } = coverageOf(loaded);
  if (d < from || d > to) fail(notFound(`the timetables published cover ${from} to ${to}; ${d} is outside them`));
  return d;
};

/** The second of the day to start from: the time given, else now when the date is today, else midnight. */
export const startOf = (deps: Deps, date: string, time: string | undefined): number => {
  if (time !== undefined) {
    return secondsOfClock(time) ?? fail(inputError(`time must be HH:MM, 24-hour, not "${time}"`));
  }
  return date === todayOf(deps) ? clockIn(deps.timeZone, deps.now()) - (clockIn(deps.timeZone, deps.now()) % 60) : 0;
};

/** The stations a station argument stands for, or a failure naming the candidates. */
export const stationsFor = (network: Network, text: string, role: string): readonly Station[] => {
  const r = resolveStation(network, text);
  switch (r.kind) {
    case "found":
      return r.stations;
    case "none":
      return fail(inputError(`no station matches ${role} "${text}"; find_station searches by part of a name`));
    case "ambiguous":
      return fail(
        inputError(`${role} "${text}" matches several stations; name one of them, or give its code: ${r.candidates.map((s) => `${s.name} (${s.code})`).join(", ")}`),
      );
  }
};

export const stationOut = (s: Station): { code: string; name: string } => ({ code: s.code, name: s.name });

export const trainOut = (t: Train): { number: string; category: string; operator: string; from: string; to: string } => ({
  number: t.number,
  category: t.category,
  operator: t.operator.name,
  from: t.stops[0]?.name ?? "",
  to: t.stops.at(-1)?.name ?? "",
});

export const SOURCE = "Infofer's yearly timetables on data.gov.ro (static: no delays, cancellations or platforms)";

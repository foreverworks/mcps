import { isIsoDate } from "@foreverworks/mcp-kit";

import { drift, fail } from "../domain/errors.js";
import { displayName } from "../domain/text.js";
import type { CalendarRange, Operator, Stop, Timetable, Train } from "../domain/timetable.js";

/**
 * Infofer's yearly timetable XML (`trnIfSchema_v4.xsd`), one file per
 * operator and timetable year, read 2026-12-03:
 *
 *   <XmlIf><XmlMts><Mt DataExport="20261202" MtValabilDeLa="20261213" MtValabilPinaLa="20271211">
 *   <Trenuri><Tren CategorieTren="IR" Numar="1741" Operator="..."> <Trase><Trasa>
 *     <ElementTrasa Secventa="1" CodStaOrigine="..." DenStaOrigine="..." CodStaDest="..." DenStaDestinatie="..."
 *       OraP="55320" OraS="55560" Km="4433" TipOprire="N" StationareSecunde="0"/> ...
 *   </Trasa></Trase> <RestrictiiTren><CalendarTren DeLa="20261213" PinaLa="20271211" Zile="16767"/>...</RestrictiiTren></Tren>
 *
 * One ElementTrasa per section between two consecutive stations, in Secventa
 * order. OraP is the departure from the section's first station and OraS the
 * arrival at its last, in seconds after midnight that wrap at midnight. Km is
 * the section's length in metres. TipOprire says whether the train stops at
 * the section's FIRST station: C and A are stops for passengers, N passes, T
 * is a technical halt. Zile is a bit set, bit 0 Monday to bit 6 Sunday; the
 * higher bits (7, 8, 9, 14 seen) are not weekdays and are ignored. Holidays
 * appear as gaps between ranges. A train with no CalendarTren runs every day
 * of the timetable. Pure.
 */

const ATTR = /([A-Za-z_][\w.-]*)="([^"]*)"/g;
const TAG = /<(\/?)(Mt|Tren|Trasa|ElementTrasa|CalendarTren)\b([^>]*)>/g;

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
/** XML's and HTML's entities, read in one pass: `&amp;lt;` is the text `&lt;`, not `<`. */
export const decode = (s: string): string =>
  s.includes("&")
    ? s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) =>
        e.startsWith("#x") || e.startsWith("#X") ? String.fromCodePoint(parseInt(e.slice(2), 16)) : e.startsWith("#") ? String.fromCodePoint(Number(e.slice(1))) : (ENTITIES[e] ?? whole),
      )
    : s;

const attrsOf = (text: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(ATTR)) out[m[1] ?? ""] = decode(m[2] ?? "");
  return out;
};

/** "20261213" as "2026-12-13"; undefined when it is not a date. */
const dateOf = (yyyymmdd: string | undefined): string | undefined => {
  if (yyyymmdd === undefined || !/^\d{8}$/.test(yyyymmdd)) return undefined;
  const iso = `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
  return isIsoDate(iso) ? iso : undefined;
};

const WEEKDAY_BITS = 0b111_1111;
const PASSENGER_STOP = new Set(["C", "A"]);

type Section = Record<string, string>;

const num = (s: string | undefined, what: string, where: string): number => {
  const n = Number(s);
  if (s === undefined || s === "" || !Number.isFinite(n)) fail(drift(`${where}: ${what} is "${s ?? ""}", not a number`));
  return n;
};

/** The passenger stops of one train, from its sections in order. */
const stopsOf = (sections: readonly Section[], where: string): readonly Stop[] => {
  const sorted = [...sections].sort((a, b) => Number(a["Secventa"]) - Number(b["Secventa"]));
  let last = -Infinity;
  // Times wrap at midnight: each is the first at or after the one before.
  const roll = (seconds: number): number => {
    let t = seconds;
    while (t < last) t += 86_400;
    last = t;
    return t;
  };
  const first = sorted[0];
  if (first === undefined) return [];
  const stops: Stop[] = [
    { code: first["CodStaOrigine"] ?? "", name: displayName(first["DenStaOrigine"] ?? ""), arrival: undefined, departure: roll(num(first["OraP"], "OraP", where)), metres: 0 },
  ];
  let metres = 0;
  sorted.forEach((section, i) => {
    metres += Number(section["Km"]) || 0;
    const arrival = roll(num(section["OraS"], "OraS", where));
    const next = sorted[i + 1];
    const departure = next === undefined ? undefined : roll(num(next["OraP"], "OraP", where));
    if (next !== undefined && !PASSENGER_STOP.has(next["TipOprire"] ?? "")) return;
    stops.push({ code: section["CodStaDest"] ?? "", name: displayName(section["DenStaDestinatie"] ?? ""), arrival, departure, metres });
  });
  return stops;
};

export type ParsedFile = { readonly validFrom: string; readonly validTo: string; readonly exportedOn: string | undefined; readonly trains: readonly Train[] };

/** One operator's timetable file. `what` names it in errors. */
export const timetableIn = (text: string, operator: Operator, what: string): ParsedFile => {
  const head = text.slice(0, 600).toLowerCase();
  if (head.includes("<html") || head.includes("<!doctype html")) fail(drift(`${what} is an HTML page, not Infofer's timetable XML`));
  if (!/<XmlIf\b/.test(text.slice(0, 2000))) fail(drift(`${what} is not Infofer's timetable XML (no XmlIf element)`));
  let validFrom: string | undefined;
  let validTo: string | undefined;
  let exportedOn: string | undefined;
  const trains: Train[] = [];
  let current: { attrs: Record<string, string>; sections: Section[]; calendar: CalendarRange[]; routes: number } | undefined;

  for (const m of text.matchAll(TAG)) {
    const closing = m[1] === "/";
    const name = m[2];
    if (name === "Mt" && !closing) {
      const a = attrsOf(m[3] ?? "");
      validFrom = dateOf(a["MtValabilDeLa"]);
      validTo = dateOf(a["MtValabilPinaLa"]);
      exportedOn = dateOf(a["DataExport"]);
    } else if (name === "Tren" && !closing) {
      current = { attrs: attrsOf(m[3] ?? ""), sections: [], calendar: [], routes: 0 };
    } else if (name === "Trasa" && !closing && current !== undefined) {
      current.routes += 1;
    } else if (name === "ElementTrasa" && !closing && current !== undefined && current.routes <= 1) {
      // Every train seen has one Trasa (Tip="Implicita"); should a second appear, only the first is read rather than both mixed.
      current.sections.push(attrsOf(m[3] ?? ""));
    } else if (name === "CalendarTren" && !closing && current !== undefined) {
      const a = attrsOf(m[3] ?? "");
      const bad = (): never => fail(drift(`${what}: train ${current?.attrs["Numar"] ?? "?"} has a calendar range "${a["DeLa"] ?? ""}" to "${a["PinaLa"] ?? ""}"`));
      const from = dateOf(a["DeLa"]) ?? bad();
      const to = dateOf(a["PinaLa"]) ?? bad();
      // Tip is "Da" (runs) in every file seen; a range that is not one is skipped rather than read as running.
      if ((a["Tip"] ?? "Da") === "Da") current.calendar.push({ from, to, weekdays: Number(a["Zile"] ?? "0") & WEEKDAY_BITS });
    } else if (name === "Tren" && closing && current !== undefined) {
      const before = (): never => fail(drift(`${what} has a train before its Mt validity dates`));
      const trainFrom = validFrom ?? before();
      const trainTo = validTo ?? before();
      const number = current.attrs["Numar"] ?? "";
      const stops = stopsOf(current.sections, `${what}, train ${number}`);
      if (number !== "" && stops.length >= 2) {
        trains.push({
          number,
          category: current.attrs["CategorieTren"] ?? "",
          operator,
          stops,
          calendar: current.calendar.length > 0 ? current.calendar : undefined,
          validFrom: trainFrom,
          validTo: trainTo,
        });
      }
      current = undefined;
    }
  }
  const noMt = (): never => fail(drift(`${what} has no Mt element with MtValabilDeLa and MtValabilPinaLa`));
  const from = validFrom ?? noMt();
  const to = validTo ?? noMt();
  if (trains.length === 0) fail(drift(`${what} holds no trains`));
  return { validFrom: from, validTo: to, exportedOn, trains };
};

export type { Timetable };

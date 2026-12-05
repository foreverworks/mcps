import { dayTypes, activeOn } from "../../domain/calendar.js";
import { metresBetween } from "../../domain/network.js";
import { searchPlaces } from "../../domain/places.js";
import { firstAndLast } from "../../domain/schedule.js";
import type { Deps, Loaded } from "../ports.js";
import { checkedDate, clock, lineNames, lineOut, placeOut, sourceOf, todayOf, whereOf } from "./common.js";

export const findStation = async (deps: Deps, a: { query: string; limit: number; kind?: "metro" | "surface" | undefined }): Promise<Record<string, unknown>> => {
  const loaded = await deps.feed.loaded();
  const coordinates = /^\s*(-?\d{1,2}\.\d+)\s*[,; ]\s*(-?\d{1,3}\.\d+)\s*$/.exec(a.query);
  if (coordinates !== null) {
    const lat = Number(coordinates[1]);
    const lon = Number(coordinates[2]);
    const near = loaded.places
      .filter((p) => a.kind === undefined || p.kind === a.kind)
      .map((p) => ({ p, metres: Math.round(metresBetween(lat, lon, p.lat, p.lon)) }))
      .filter((x) => x.metres <= 1000)
      .sort((x, y) => x.metres - y.metres)
      .slice(0, a.limit);
    return { query: a.query, places: near.map((x) => ({ ...placeOut(loaded, x.p), metres_away: x.metres })) };
  }
  const matches = searchPlaces(loaded.places, a.query).filter((m) => a.kind === undefined || m.place.kind === a.kind);
  return {
    query: a.query,
    places: matches.slice(0, a.limit).map((m) => {
      const out = placeOut(loaded, m.place);
      const claimed = claimedLines(m.place.name);
      const lines = out["lines"] as string[];
      const mismatch = m.place.kind === "metro" && claimed.length > 0 && !claimed.some((c) => lines.includes(c));
      return { ...out, match: m.score >= 100 ? "exact" : m.score >= 60 ? "partial" : "spelling", ...(mismatch ? { feed_note: `the feed names this hall "${m.place.name}", but its timetable has ${lines.join(", ")} trains calling here` } : {}) };
    }),
    ...(matches.length === 0 ? { hint: "nothing matched: try fewer words, or part of the name (\"unirii\", \"gara\")" } : {}),
  };
};

const WAYS: Record<number, string> = { 1: "walkway", 2: "stairs", 3: "moving walkway", 4: "escalator", 5: "elevator", 6: "fare gate", 7: "exit gate" };

/** Lines a platform's name claims ("Piața Victoriei 1 (M1)") that do not call there: the feed's names and its trips disagree. */
const claimedLines = (name: string): string[] => [...name.matchAll(/\(([^)]*)\)/g)].flatMap((m) => (m[1] ?? "").split("/")).map((x) => x.trim().toUpperCase()).map((x) => (/^\d+$/.test(x) ? `M${x}` : x)).filter((x) => /^M\d$/.test(x));

export const station = async (deps: Deps, a: { station: string; date?: string | undefined }): Promise<Record<string, unknown>> => {
  const loaded = await deps.feed.loaded();
  const where = whereOf(loaded, a.station, "station");
  const { feed, network } = loaded;
  const stops = [...new Set(where.endpoints.map((e) => e.stop))];
  const stations = [...new Set(where.places.flatMap((p) => p.stations))];

  const platforms = stops.map((s) => {
    const stop = feed.stops[s];
    const lines = lineNames(loaded, [...new Set((network.patternsAt[s] ?? []).map((x) => network.patterns[x.pattern]?.route ?? -1))].filter((r) => r >= 0));
    const towards = [...new Set((network.patternsAt[s] ?? []).filter((x) => x.position < (network.patterns[x.pattern]?.stops.length ?? 0) - 1).map((x) => network.patterns[x.pattern]?.headsign ?? ""))].filter((h) => h !== "");
    const claimed = claimedLines(stop?.name ?? "");
    const mismatch = claimed.length > 0 && network.metro[s] && !claimed.some((c) => lines.includes(c));
    return {
      id: stop?.id,
      name: stop?.name,
      ...(stop?.platformCode ? { platform: stop.platformCode } : {}),
      ...(stop?.desc ? { street: stop.desc } : {}),
      lines,
      towards,
      ...(stop?.level ? { level: feed.levels.get(stop.level)?.name ?? stop.level } : {}),
      ...(mismatch ? { feed_note: `the feed names this platform "${stop?.name}", but its timetable has ${lines.join(", ")} trains calling here` } : {}),
    };
  });

  const children = (parents: readonly number[]): number[] => feed.stops.flatMap((s, i) => (parents.includes(s.parent) ? [i] : []));
  const entrances = children(stations)
    .filter((i) => feed.stops[i]?.kind === "entrance")
    .map((i) => {
      const e = feed.stops[i];
      const touching = feed.pathways.filter((p) => p.from === i || p.to === i);
      const ways = [...new Set(touching.map((p) => `${WAYS[p.mode] ?? "path"}${!p.bidirectional && (p.mode === 4 || p.mode === 3) ? (p.to === i ? " (up to the street only)" : " (down only)") : ""}`))];
      return {
        id: e?.id,
        name: e?.name,
        ...(e?.desc ? { street: e.desc } : {}),
        lat: e?.lat,
        lon: e?.lon,
        ways,
        ...(e?.level ? { level: feed.levels.get(e.level)?.name ?? e.level } : {}),
      };
    });
  const amenityStops = new Set([...stations, ...stops, ...children(stations)]);
  const amenities = [...new Set(feed.amenities.filter((x) => amenityStops.has(x.stop)).map((x) => `${x.type}${x.available ? "" : " (out of service)"}`))];
  const levels = [...new Set([...amenityStops].map((i) => feed.stops[i]?.level ?? "").filter((l) => l !== ""))]
    .map((l) => feed.levels.get(l))
    .filter((l) => l !== undefined)
    .sort((x, y) => x.index - y.index)
    .map((l) => l.name);

  const from = a.date === undefined ? todayOf(deps) : checkedDate(deps, loaded, a.date);
  const days = dayTypes(from).filter((d) => d.date <= loaded.feed.info.end);
  const service = Object.fromEntries(
    days.map((d) => [
      d.name,
      {
        date: d.date,
        departures: firstAndLast(network, stops, activeOn(feed, d.date))
          .map((x) => {
            const route = feed.routes[x.route];
            return { ...(route === undefined ? {} : lineOut(loaded, route)), towards: x.headsign, from: feed.stops[x.stop]?.name, first: clock(x.first), last: clock(x.last), trips: x.count };
          })
          .sort((x, y) => String(x.line).localeCompare(String(y.line), "en", { numeric: true }) || String(x.towards).localeCompare(String(y.towards))),
      },
    ]),
  );

  return {
    name: where.name,
    places: where.places.map((p) => p.id),
    lines: lineNames(loaded, [...new Set(where.places.flatMap((p) => p.routes))]),
    platforms,
    ...(entrances.length > 0 ? { entrances } : {}),
    ...(levels.length > 0 ? { levels } : {}),
    ...(amenities.length > 0 ? { amenities } : {}),
    first_and_last: service,
    source: sourceOf(loaded),
  };
};

/** Every place a stop id or a name of a place belongs to, for filters. */
export const stopIdsOf = (loaded: Loaded, text: string): Set<string> => {
  const where = whereOf(loaded, text, "station");
  const ids = new Set<string>();
  for (const e of where.endpoints) {
    const s = loaded.feed.stops[e.stop];
    if (s === undefined) continue;
    ids.add(s.id);
    const parent = loaded.feed.stops[s.parent];
    if (parent !== undefined) ids.add(parent.id);
  }
  for (const p of where.places) for (const st of p.stations) ids.add(loaded.feed.stops[st]?.id ?? "");
  ids.delete("");
  return ids;
};


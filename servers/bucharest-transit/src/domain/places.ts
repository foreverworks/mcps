import { metresBetween, type Network, routesAt } from "./network.js";
import { editDistance, normalised } from "./text.js";

/**
 * Places a person names: a metro station, one hall of a metro station that
 * has two (Piața Unirii 1 and 2), the halls sharing a name (Dristor 1 and 2
 * are "Dristor"), or a surface stop, which is every stop of that name close
 * together, both directions. Pure.
 */

export type PlaceKind = "metro" | "surface";

export type Place = {
  /** metro:<station stop_id>, metro:<station stop_id>:<hall>, or stop:<stop_id>; stable while the feed keeps its ids. */
  readonly id: string;
  readonly name: string;
  readonly kind: PlaceKind;
  /** Where on the street, for surface stops whose name is shared: the stops' descriptions. */
  readonly detail: string;
  /** Boardable stop indices. */
  readonly stops: readonly number[];
  /** The metro stations (parent stop indices) whose entrances and amenities belong to this place. */
  readonly stations: readonly number[];
  readonly lat: number;
  readonly lon: number;
  readonly routes: readonly number[];
  /** Trips calling, to rank places of equal match. */
  readonly calls: number;
  readonly key: string;
};

/** A surface stop this close to another of the same name is the same place (the other side of the street). */
const SAME_PLACE_METRES = 350;

const centre = (network: Network, indices: readonly number[]): { lat: number; lon: number } => {
  const points = indices.map((i) => network.feed.stops[i]).filter((s) => s !== undefined);
  return { lat: points.reduce((a, s) => a + s.lat, 0) / Math.max(1, points.length), lon: points.reduce((a, s) => a + s.lon, 0) / Math.max(1, points.length) };
};

/** "Dristor 1" and "Gara de Nord 2 (M4)" share a base name with their twin: "Dristor", "Gara de Nord". */
const baseName = (name: string): string => name.replace(/\s+\d+(\s*\([^)]*\))?$/, "").trim();

export const placesOf = (network: Network): readonly Place[] => {
  const { feed, boardable, stationOf } = network;
  const stops = feed.stops;
  const callsAt = new Int32Array(stops.length);
  for (const p of network.patterns) for (const s of p.stops) callsAt[s] = (callsAt[s] ?? 0) + p.trips.length;
  const place = (id: string, name: string, kind: PlaceKind, members: readonly number[], stations: readonly number[], detail = ""): Place => ({
    id,
    name,
    kind,
    detail,
    stops: members,
    stations,
    ...centre(network, stations.length > 0 ? stations : members),
    routes: routesAt(network, members),
    calls: members.reduce((a, s) => a + (callsAt[s] ?? 0), 0),
    key: normalised(name),
  });

  // Metro: boardable stops under a station, grouped by that station.
  const underStation = new Map<number, number[]>();
  const surface: number[] = [];
  stops.forEach((_, i) => {
    if (!boardable[i]) return;
    const station = stationOf[i] ?? i;
    if (station !== i && network.metro[i]) {
      const list = underStation.get(station);
      if (list === undefined) underStation.set(station, [i]);
      else list.push(i);
    } else surface.push(i);
  });

  const places: Place[] = [];
  const stationByName = new Map<string, number>();
  stops.forEach((s, i) => {
    if (s.kind === "station") stationByName.set(normalised(s.name), i);
  });
  const groups = new Map<string, { name: string; stations: number[] }>();
  for (const [station, members] of underStation) {
    const s = stops[station];
    if (s === undefined) continue;
    const id = `metro:${s.id}`;
    places.push(place(id, s.name, "metro", members, [station]));
    // A station with two halls: each hall is a place of its own too.
    const halls = new Map<string, number[]>();
    for (const m of members) {
      const name = stops[m]?.name ?? "";
      if (normalised(name) === normalised(s.name)) continue;
      const list = halls.get(name);
      if (list === undefined) halls.set(name, [m]);
      else list.push(m);
    }
    if (halls.size > 1) {
      [...halls.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .forEach(([name, hall], k) => places.push(place(`${id}:${k + 1}`, name, "metro", hall, [station])));
    }
    const base = baseName(s.name);
    if (base !== s.name) {
      const g = groups.get(normalised(base));
      if (g === undefined) groups.set(normalised(base), { name: base, stations: [station] });
      else g.stations.push(station);
    }
  }
  for (const [key, g] of groups) {
    if (g.stations.length < 2) continue;
    const named = stationByName.get(key);
    const members = g.stations.flatMap((st) => underStation.get(st) ?? []);
    const stations = named === undefined ? g.stations : [named, ...g.stations];
    places.push(place(named === undefined ? `metro:${stops[g.stations[0] ?? 0]?.id ?? key}+` : `metro:${stops[named]?.id ?? key}`, stops[named ?? -1]?.name ?? g.name, "metro", members, stations));
  }

  // Surface: stops of one name, clustered so far-apart stops of a common name stay apart.
  const byName = new Map<string, number[]>();
  for (const i of surface) {
    const key = normalised(stops[i]?.name ?? "");
    const list = byName.get(key);
    if (list === undefined) byName.set(key, [i]);
    else list.push(i);
  }
  for (const members of byName.values()) {
    const clusters: number[][] = [];
    for (const i of members) {
      const s = stops[i];
      if (s === undefined) continue;
      const near = clusters.filter((c) => c.some((j) => metresBetween(s.lat, s.lon, stops[j]?.lat ?? 0, stops[j]?.lon ?? 0) <= SAME_PLACE_METRES));
      const merged = [i, ...near.flat()];
      for (const c of near) clusters.splice(clusters.indexOf(c), 1);
      clusters.push(merged);
    }
    for (const c of clusters) {
      c.sort((a, b) => (stops[a]?.id ?? "").localeCompare(stops[b]?.id ?? ""));
      const first = stops[c[0] ?? 0];
      if (first === undefined) continue;
      const detail = [...new Set(c.map((i) => stops[i]?.desc ?? "").filter((d) => d !== ""))].join("; ");
      places.push(place(`stop:${first.id}`, first.name, "surface", c, [], detail));
    }
  }
  return places;
};

export type Match = { readonly place: Place; readonly score: number };

/** How well `query` (normalised) names `key`: 100 exact, 80 a prefix, 70 a run of its words, 60 word prefixes, under 50 a near spelling, 0 none. */
export const scoreOf = (query: string, key: string): number => {
  if (query === "" || key === "") return 0;
  if (key === query) return 100;
  if (key.startsWith(`${query} `)) return 80;
  if (` ${key} `.includes(` ${query} `)) return 70;
  const q = query.split(" ");
  const k = key.split(" ");
  if (q.every((w) => k.some((x) => x.startsWith(w)))) return 60;
  let penalty = 0;
  for (const w of q) {
    const limit = w.length >= 7 ? 2 : w.length >= 4 ? 1 : 0;
    const best = Math.min(...k.map((x) => (x.startsWith(w) ? 0 : editDistance(w, x.slice(0, Math.max(w.length, x.length)), limit))));
    if (best > limit) return 0;
    penalty += best;
  }
  return 50 - penalty * 5;
};

/** Places matching `text`, best first: by score, then metro before surface, then the busiest. */
export const searchPlaces = (places: readonly Place[], text: string): readonly Match[] => {
  const query = normalised(text);
  const byId = places.filter((p) => p.id === text.trim() || p.id === `stop:${text.trim()}` || p.id === `metro:${text.trim()}`);
  if (byId.length > 0) return byId.map((place) => ({ place, score: 100 }));
  return places
    .map((place) => ({ place, score: scoreOf(query, place.key) }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || (a.place.kind === b.place.kind ? 0 : a.place.kind === "metro" ? -1 : 1) || b.place.calls - a.place.calls);
};

/** Places this close to the best match, matched as well, are one place to a traveller: the metro station and the bus stops above it. */
const ONE_PLACE_METRES = 700;

export type Resolved =
  | { readonly kind: "found"; readonly name: string; readonly places: readonly Place[] }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous"; readonly candidates: readonly Place[] };

/**
 * What a place argument stands for. The best match and everything matched as
 * well within walking distance of it ("Piata Unirii" is the metro station and
 * the tram and bus stops above it); several equally good matches far apart
 * are ambiguous.
 */
export const resolvePlace = (places: readonly Place[], text: string): Resolved => {
  const matches = searchPlaces(places, text);
  const best = matches[0];
  if (best === undefined) return { kind: "none" };
  const top = matches.filter((m) => m.score === best.score).map((m) => m.place);
  const near = top.filter((p) => metresBetween(p.lat, p.lon, best.place.lat, best.place.lon) <= ONE_PLACE_METRES);
  if (near.length < top.length) {
    // A metro station named exactly wins over surface stops of the same name elsewhere.
    const far = top.filter((p) => !near.includes(p));
    if (!(best.score === 100 && best.place.kind === "metro" && far.every((p) => p.kind === "surface"))) return { kind: "ambiguous", candidates: top.slice(0, 8) };
  }
  // A hall and its whole station both match: the hall is what was asked for when it matched better.
  const chosen = near.filter((p) => !near.some((o) => o !== p && o.stops.length > p.stops.length && p.stops.every((s) => o.stops.includes(s)) && best.place !== p));
  return { kind: "found", name: best.place.name, places: chosen.length > 0 ? chosen : [best.place] };
};

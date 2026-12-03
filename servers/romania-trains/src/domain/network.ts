import { normalised } from "./text.js";
import { type Timetable, type Train, trainKey } from "./timetable.js";

/**
 * Every loaded timetable, indexed for the questions the tools ask: which
 * station a name means, which trains stop where, which train a number is.
 * Built once per load. Pure.
 */

export type Station = {
  readonly code: string;
  readonly name: string;
  readonly key: string;
  /** How many trains stop here, over every loaded timetable: the busier station ranks first. */
  readonly trains: number;
};

/** A train stopping at a station: the train and the index of the stop. */
export type Call = { readonly train: Train; readonly index: number };

export type Network = {
  readonly timetables: readonly Timetable[];
  readonly trains: readonly Train[];
  readonly stations: ReadonlyMap<string, Station>;
  readonly calls: ReadonlyMap<string, readonly Call[]>;
  readonly byNumber: ReadonlyMap<string, readonly Train[]>;
};

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
};

export const networkOf = (timetables: readonly Timetable[]): Network => {
  const trains = timetables.flatMap((t) => t.trains);
  const calls = new Map<string, Call[]>();
  const byNumber = new Map<string, Train[]>();
  const names = new Map<string, Map<string, number>>();
  for (const train of trains) {
    push(byNumber, trainKey(train.number), train);
    train.stops.forEach((stop, index) => {
      push(calls, stop.code, { train, index });
      const seen = names.get(stop.code) ?? new Map<string, number>();
      seen.set(stop.name, (seen.get(stop.name) ?? 0) + 1);
      names.set(stop.code, seen);
    });
  }
  const stations = new Map<string, Station>();
  for (const [code, seen] of names) {
    // The name most trains give the station: the files agree but for the odd spelling.
    const name = [...seen.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? code;
    stations.set(code, { code, name, key: normalised(name), trains: calls.get(code)?.length ?? 0 });
  }
  return { timetables, trains, stations, calls, byNumber };
};

/** How well a station's name answers a query: 0 exact, 1 starts with it, 2 a word starts with it, 3 contains it; undefined no match. */
const scoreOf = (key: string, query: string): number | undefined => {
  if (key === query) return 0;
  if (key.startsWith(`${query} `)) return 1;
  if (key.startsWith(query) || key.includes(` ${query}`)) return 2;
  if (key.includes(query)) return 3;
  return undefined;
};

/** Stations matching a query, best first: closest match, then busiest. */
export const searchStations = (network: Network, query: string): readonly Station[] => {
  const q = normalised(query);
  if (q === "") return [];
  return [...network.stations.values()]
    .map((station) => ({ station, score: scoreOf(station.key, q) }))
    .filter((s): s is { station: Station; score: number } => s.score !== undefined)
    .sort((a, b) => a.score - b.score || b.station.trains - a.station.trains || a.station.name.localeCompare(b.station.name))
    .map((s) => s.station);
};

/** At most this many stations stand for one name ("Timișoara" is its five stations). */
export const MAX_GROUP = 6;

export type Resolved =
  | { readonly kind: "found"; readonly stations: readonly Station[] }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous"; readonly candidates: readonly Station[] };

/**
 * What a station argument means: a code is that station; a name that is
 * exactly a station's is that one; otherwise every station whose name starts
 * with the words given ("Timisoara" is Timișoara Nord, Est, Sud ...), when
 * that is a handful. Anything looser is for find_station.
 */
export const resolveStation = (network: Network, text: string): Resolved => {
  const trimmed = text.trim();
  const byCode = network.stations.get(trimmed);
  if (byCode !== undefined) return { kind: "found", stations: [byCode] };
  const q = normalised(trimmed);
  if (q === "") return { kind: "none" };
  const all = [...network.stations.values()];
  const exact = all.filter((s) => s.key === q);
  if (exact.length > 0) return { kind: "found", stations: exact };
  const group = all.filter((s) => s.key.startsWith(`${q} `)).sort((a, b) => b.trains - a.trains);
  if (group.length > 0 && group.length <= MAX_GROUP) return { kind: "found", stations: group };
  const candidates = group.length > 0 ? group : searchStations(network, trimmed);
  return candidates.length === 0 ? { kind: "none" } : { kind: "ambiguous", candidates: candidates.slice(0, 8) };
};

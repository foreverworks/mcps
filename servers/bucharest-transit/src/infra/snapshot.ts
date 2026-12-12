import type { FeedSource } from "../app/ports.js";
import type { Agency, Attribution, Fares, Feed, FeedInfo, Pathway, Route, Service, Stop, Transfer, Trip } from "../domain/feed.js";
import type { Footpath, Network, Pattern } from "../domain/network.js";
import type { Place } from "../domain/places.js";

/**
 * The indexed feed as one binary snapshot, so a Cloudflare Worker (128 MB
 * isolate) never parses the GTFS zip, which peaks near 340 MB. No Node API
 * is used here: only typed arrays, DataView and TextEncoder/TextDecoder.
 *
 *   header (16 bytes, little endian): "BTSNAP\0\1", u32 length of the JSON
 *   section, u32 offset of the data section (8-aligned)
 *   JSON section: the plain parts (Maps and Sets as arrays, undefined as
 *   null) and the directory of the typed arrays
 *   data section: every typed array's bytes, each starting on an 8-byte
 *   boundary, in the order of the directory
 *
 * Decoding makes views over the one buffer it is given, so the data is held
 * once: the stop times (the bulk, four Int32Arrays), the trips' numbers,
 * the footpaths and each pattern's stops and trips (one packed array per
 * kind, a subarray per pattern) are not copied. `patternsAt` is derived at
 * decode from the patterns, as `networkOf` derives it, rather than stored.
 */

export const SNAPSHOT_FORMAT = "bucharest-transit/1";

const MAGIC = [0x42, 0x54, 0x53, 0x4e, 0x41, 0x50, 0x00, 0x01];
const HEADER = 16;

export type Indexed = { readonly feed: Feed; readonly network: Network; readonly places: readonly Place[]; readonly source: FeedSource };

type Column = Int32Array | Uint8Array;
type Directory = Record<string, { readonly kind: "i32" | "u8"; readonly offset: number; readonly length: number }>;

/** What the JSON section holds: everything that is not a typed array. */
type Plain = {
  readonly format: string;
  readonly info: FeedInfo;
  readonly agencies: readonly Agency[];
  readonly routes: readonly Route[];
  readonly stops: readonly Stop[];
  readonly services: readonly (Omit<Service, "added" | "removed"> & { readonly added: readonly string[]; readonly removed: readonly string[] })[];
  readonly tripIds: readonly string[];
  /** Headsigns of trips and patterns, each distinct text once. */
  readonly headsigns: readonly string[];
  readonly pathways: readonly (Omit<Pathway, "seconds"> & { readonly seconds: number | null })[];
  readonly transfers: readonly (Omit<Transfer, "minSeconds"> & { readonly minSeconds: number | null })[];
  readonly levels: readonly (readonly [string, { readonly index: number; readonly name: string }])[];
  readonly amenities: Feed["amenities"];
  readonly fares: Omit<Fares, "routeNetworks" | "transferRules"> & {
    readonly routeNetworks: readonly (readonly [string, string])[];
    readonly transferRules: readonly { readonly from: string; readonly to: string; readonly transferCount: number | null; readonly durationLimit: number | null; readonly durationLimitType: number | null; readonly fareTransferType: number }[];
  };
  readonly attributions: readonly Attribution[];
  readonly places: readonly Place[];
  readonly source: { readonly url: string; readonly origin: FeedSource["origin"]; readonly etag: string | null; readonly lastModified: string | null; readonly fetchedAt: number; readonly checkedAt: number; readonly bytes: number };
  readonly arrays: Directory;
};

const orNull = <T>(value: T | undefined): T | null => (value === undefined ? null : value);
const orUndefined = <T>(value: T | null): T | undefined => (value === null ? undefined : value);

const align8 = (n: number): number => (n + 7) & ~7;

const table = (): { readonly of: (text: string) => number; readonly all: () => string[] } => {
  const index = new Map<string, number>();
  const list: string[] = [];
  return {
    of: (text) => {
      const known = index.get(text);
      if (known !== undefined) return known;
      index.set(text, list.length);
      list.push(text);
      return list.length - 1;
    },
    all: () => list,
  };
};

/** Concatenate the arrays of each list into one, with the offsets (one more than the lists) that cut it again. */
const packed = (lists: readonly Int32Array[]): { readonly data: Int32Array; readonly offsets: Int32Array } => {
  const offsets = new Int32Array(lists.length + 1);
  lists.forEach((l, i) => {
    offsets[i + 1] = (offsets[i] ?? 0) + l.length;
  });
  const data = new Int32Array(offsets[lists.length] ?? 0);
  lists.forEach((l, i) => data.set(l, offsets[i] ?? 0));
  return { data, offsets };
};

export const encodeIndex = (indexed: Indexed): Uint8Array => {
  const { feed, network, places, source } = indexed;
  const columns = new Map<string, Column>();
  const put = (name: string, data: Column): void => void columns.set(name, data);
  const headsigns = table();

  put("stopTimes.stop", feed.stopTimes.stop);
  put("stopTimes.arrival", feed.stopTimes.arrival);
  put("stopTimes.departure", feed.stopTimes.departure);
  put("stopTimes.sequence", feed.stopTimes.sequence);

  put("trip.route", Int32Array.from(feed.trips, (t) => t.route));
  put("trip.service", Int32Array.from(feed.trips, (t) => t.service));
  put("trip.headsign", Int32Array.from(feed.trips, (t) => headsigns.of(t.headsign)));
  put("trip.direction", Int32Array.from(feed.trips, (t) => t.direction));
  put("trip.first", Int32Array.from(feed.trips, (t) => t.first));
  put("trip.count", Int32Array.from(feed.trips, (t) => t.count));

  const { patterns } = network;
  put("pattern.route", Int32Array.from(patterns, (p) => p.route));
  put("pattern.service", Int32Array.from(patterns, (p) => p.service));
  put("pattern.headsign", Int32Array.from(patterns, (p) => headsigns.of(p.headsign)));
  put("pattern.direction", Int32Array.from(patterns, (p) => p.direction));
  const patternStops = packed(patterns.map((p) => p.stops));
  put("pattern.stops", patternStops.data);
  put("pattern.stopsAt", patternStops.offsets);
  const patternTrips = packed(patterns.map((p) => p.trips));
  put("pattern.trips", patternTrips.data);
  put("pattern.tripsAt", patternTrips.offsets);

  const footCounts = network.footpaths.map((list) => list.length);
  const footAt = new Int32Array(footCounts.length + 1);
  footCounts.forEach((n, i) => {
    footAt[i + 1] = (footAt[i] ?? 0) + n;
  });
  const flat = network.footpaths.flat();
  put("foot.at", footAt);
  put("foot.to", Int32Array.from(flat, (f) => f.to));
  put("foot.seconds", Int32Array.from(flat, (f) => f.seconds));
  put("foot.kind", Uint8Array.from(flat, (f) => (f.kind === "in_station" ? 0 : 1)));
  put("net.boardable", network.boardable);
  put("net.stationOf", network.stationOf);
  put("net.metro", network.metro);

  const directory: Record<string, { kind: "i32" | "u8"; offset: number; length: number }> = {};
  let cursor = 0;
  for (const [name, data] of columns) {
    directory[name] = { kind: data instanceof Uint8Array ? "u8" : "i32", offset: cursor, length: data.length };
    cursor = align8(cursor + data.byteLength);
  }

  const plain: Plain = {
    format: SNAPSHOT_FORMAT,
    info: feed.info,
    agencies: feed.agencies,
    routes: feed.routes,
    stops: feed.stops,
    services: feed.services.map((s) => ({ ...s, added: [...s.added], removed: [...s.removed] })),
    tripIds: feed.trips.map((t) => t.id),
    headsigns: headsigns.all(),
    pathways: feed.pathways.map((p) => ({ ...p, seconds: orNull(p.seconds) })),
    transfers: feed.transfers.map((t) => ({ ...t, minSeconds: orNull(t.minSeconds) })),
    levels: [...feed.levels],
    amenities: feed.amenities,
    fares: {
      products: feed.fares.products,
      media: feed.fares.media,
      legRules: feed.fares.legRules,
      transferRules: feed.fares.transferRules.map((r) => ({ ...r, transferCount: orNull(r.transferCount), durationLimit: orNull(r.durationLimit), durationLimitType: orNull(r.durationLimitType) })),
      routeNetworks: [...feed.fares.routeNetworks],
    },
    attributions: feed.attributions,
    places,
    source: { ...source, etag: orNull(source.etag), lastModified: orNull(source.lastModified) },
    arrays: directory,
  };
  const json = new TextEncoder().encode(JSON.stringify(plain));
  const dataStart = align8(HEADER + json.length);
  const out = new Uint8Array(dataStart + cursor);
  out.set(MAGIC, 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, json.length, true);
  view.setUint32(12, dataStart, true);
  out.set(json, HEADER);
  for (const [name, data] of columns) out.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), dataStart + (directory[name]?.offset ?? 0));
  return out;
};

const isLittleEndian = (): boolean => new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;

export const decodeIndex = (bytes: Uint8Array): Indexed => {
  if (!isLittleEndian()) throw new Error("the snapshot is little endian and this runtime is not");
  if (bytes.length < HEADER || !MAGIC.slice(0, 6).every((b, i) => bytes[i] === b)) throw new Error(`not a ${SNAPSHOT_FORMAT} snapshot: the header is wrong`);
  if (bytes[6] !== MAGIC[6] || bytes[7] !== MAGIC[7]) throw new Error(`the snapshot's binary layout is version ${bytes[6]}.${bytes[7]}, this reader reads ${SNAPSHOT_FORMAT}`);
  const head = new DataView(bytes.buffer, bytes.byteOffset, HEADER);
  const jsonLength = head.getUint32(8, true);
  const dataStart = head.getUint32(12, true);
  if (HEADER + jsonLength > bytes.length || dataStart < HEADER + jsonLength || dataStart > bytes.length) throw new Error(`the ${SNAPSHOT_FORMAT} snapshot is truncated`);
  const plain = JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER, HEADER + jsonLength))) as Plain;
  if (plain.format !== SNAPSHOT_FORMAT) throw new Error(`the snapshot is format "${String(plain.format)}", this reader reads "${SNAPSHOT_FORMAT}"`);
  if ((bytes.byteOffset + dataStart) % 8 !== 0) throw new Error("the snapshot's buffer is not 8-byte aligned");

  const i32 = (name: string): Int32Array => {
    const entry = plain.arrays[name];
    if (entry === undefined || entry.kind !== "i32") throw new Error(`the snapshot has no ${name} array`);
    return new Int32Array(bytes.buffer, bytes.byteOffset + dataStart + entry.offset, entry.length);
  };
  const u8 = (name: string): Uint8Array => {
    const entry = plain.arrays[name];
    if (entry === undefined || entry.kind !== "u8") throw new Error(`the snapshot has no ${name} array`);
    return new Uint8Array(bytes.buffer, bytes.byteOffset + dataStart + entry.offset, entry.length);
  };

  const stopTimes = { stop: i32("stopTimes.stop"), arrival: i32("stopTimes.arrival"), departure: i32("stopTimes.departure"), sequence: i32("stopTimes.sequence") };

  const route = i32("trip.route");
  const service = i32("trip.service");
  const headsign = i32("trip.headsign");
  const direction = i32("trip.direction");
  const first = i32("trip.first");
  const count = i32("trip.count");
  const text = (i: number | undefined): string => plain.headsigns[i ?? -1] ?? "";
  const trips: Trip[] = plain.tripIds.map((id, i) => ({ id, route: route[i] ?? -1, service: service[i] ?? -1, headsign: text(headsign[i]), direction: direction[i] ?? 0, first: first[i] ?? 0, count: count[i] ?? 0 }));

  const feed: Feed = {
    info: plain.info,
    agencies: plain.agencies,
    routes: plain.routes,
    stops: plain.stops,
    services: plain.services.map((s) => ({ ...s, added: new Set(s.added), removed: new Set(s.removed) })),
    trips,
    stopTimes,
    pathways: plain.pathways.map((p) => ({ ...p, seconds: orUndefined(p.seconds) })),
    transfers: plain.transfers.map((t) => ({ ...t, minSeconds: orUndefined(t.minSeconds) })),
    levels: new Map(plain.levels),
    amenities: plain.amenities,
    fares: {
      products: plain.fares.products,
      media: plain.fares.media,
      legRules: plain.fares.legRules,
      transferRules: plain.fares.transferRules.map((r) => ({ ...r, transferCount: orUndefined(r.transferCount), durationLimit: orUndefined(r.durationLimit), durationLimitType: orUndefined(r.durationLimitType) })),
      routeNetworks: new Map(plain.fares.routeNetworks),
    },
    attributions: plain.attributions,
  };

  const stopsData = i32("pattern.stops");
  const stopsAt = i32("pattern.stopsAt");
  const tripsData = i32("pattern.trips");
  const tripsAt = i32("pattern.tripsAt");
  const pRoute = i32("pattern.route");
  const pService = i32("pattern.service");
  const pHeadsign = i32("pattern.headsign");
  const pDirection = i32("pattern.direction");
  const patterns: Pattern[] = Array.from(pRoute, (_, p) => ({
    route: pRoute[p] ?? -1,
    service: pService[p] ?? -1,
    headsign: text(pHeadsign[p]),
    direction: pDirection[p] ?? 0,
    stops: stopsData.subarray(stopsAt[p] ?? 0, stopsAt[p + 1] ?? 0),
    trips: tripsData.subarray(tripsAt[p] ?? 0, tripsAt[p + 1] ?? 0),
  }));
  const patternsAt: { pattern: number; position: number }[][] = feed.stops.map(() => []);
  patterns.forEach((p, i) => p.stops.forEach((s, position) => patternsAt[s]?.push({ pattern: i, position })));

  const footAt = i32("foot.at");
  const footTo = i32("foot.to");
  const footSeconds = i32("foot.seconds");
  const footKind = u8("foot.kind");
  const footpaths: Footpath[][] = feed.stops.map((_, s) => {
    const list: Footpath[] = [];
    for (let k = footAt[s] ?? 0; k < (footAt[s + 1] ?? 0); k += 1) list.push({ to: footTo[k] ?? 0, seconds: footSeconds[k] ?? 0, kind: footKind[k] === 0 ? "in_station" : "street" });
    return list;
  });

  const network: Network = { feed, patterns, patternsAt, footpaths, boardable: u8("net.boardable"), stationOf: i32("net.stationOf"), metro: u8("net.metro") };
  const source: FeedSource = { ...plain.source, etag: orUndefined(plain.source.etag), lastModified: orUndefined(plain.source.lastModified) };
  return { feed, network, places: plain.places, source };
};

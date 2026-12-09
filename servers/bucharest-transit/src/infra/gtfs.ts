import { drift, fail } from "../domain/errors.js";
import {
  type Agency,
  type Attribution,
  type FareLegRule,
  type FareMedia,
  type FareProduct,
  type FareTransferRule,
  type Feed,
  type Pathway,
  type Route,
  type Service,
  type Stop,
  type StopKind,
  type Transfer,
  type Trip,
  modeOf,
} from "../domain/feed.js";
import { displayName } from "../domain/text.js";
import { distancesAlongShape, distancesBetweenStops, fillTimes, type Point } from "../domain/timing.js";
import { type Columns, eachRow } from "./csv.js";
import type { Zip } from "./zip.js";

/**
 * A GTFS ZIP read into a Feed. The files and columns read are the ones the
 * GTFS reference defines; a feed missing a required one is drift, a missing
 * optional one is an empty list. Pure apart from inflating the ZIP's entries.
 */

type Row = { readonly get: (name: string) => string };

const rowsOf = (zip: Zip, file: string, required: boolean): Row[] => {
  const data = zip.read(file);
  if (data === undefined) {
    if (required) fail(drift(`the feed has no ${file}`));
    return [];
  }
  const rows: Row[] = [];
  eachRow(data.toString("utf8"), (fields, columns) => {
    rows.push({ get: (name) => (fields[columns.index(name)] ?? "").trim() });
  });
  return rows;
};

/** GTFS dates are YYYYMMDD; everything here speaks YYYY-MM-DD. */
const isoDate = (gtfs: string): string => (/^\d{8}$/.test(gtfs) ? `${gtfs.slice(0, 4)}-${gtfs.slice(4, 6)}-${gtfs.slice(6, 8)}` : "");

/** "25:10:00" is 90600: GTFS times pass 24:00 for trips that run past midnight. */
export const secondsOfGtfsTime = (text: string): number | undefined => {
  const m = /^(\d{1,3}):(\d{2}):(\d{2})$/.exec(text.trim());
  return m === null ? undefined : Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
};

const KINDS: Record<string, StopKind> = { "": "stop", "0": "stop", "1": "station", "2": "entrance", "3": "node", "4": "boarding_area" };

const optionalNumber = (text: string): number | undefined => (text === "" ? undefined : Number(text));

export const feedOf = (zip: Zip): Feed => {
  const agencies: Agency[] = rowsOf(zip, "agency.txt", true).map((r) => ({
    id: r.get("agency_id"),
    name: r.get("agency_name"),
    url: r.get("agency_url"),
    phone: r.get("agency_phone"),
    fareUrl: r.get("agency_fare_url"),
  }));
  const defaultAgency = agencies[0]?.id ?? "";

  // Stops: parents are resolved after every stop has its index.
  const stopRows = rowsOf(zip, "stops.txt", true);
  const stopIndex = new Map(stopRows.map((r, i) => [r.get("stop_id"), i]));
  const stops: Stop[] = stopRows.map((r) => ({
    id: r.get("stop_id"),
    name: displayName(r.get("stop_name")),
    desc: r.get("stop_desc"),
    lat: Number(r.get("stop_lat")),
    lon: Number(r.get("stop_lon")),
    kind: KINDS[r.get("location_type")] ?? "stop",
    parent: stopIndex.get(r.get("parent_station")) ?? -1,
    platformCode: r.get("platform_code"),
    level: r.get("level_id"),
  }));

  const networkRows = rowsOf(zip, "route_networks.txt", false);
  const routeNetworks = new Map(networkRows.map((r) => [r.get("route_id"), r.get("network_id")]));
  const routeRows = rowsOf(zip, "routes.txt", true);
  const routes: Route[] = routeRows.map((r) => {
    const mode = modeOf(Number(r.get("route_type")));
    const id = r.get("route_id");
    const network = routeNetworks.get(id);
    return {
      id,
      agency: r.get("agency_id") || defaultAgency,
      shortName: r.get("route_short_name") || r.get("route_long_name"),
      longName: displayName(r.get("route_long_name")),
      mode,
      network: network === undefined ? (mode === "metro" ? "metro" : "surface") : /metro/i.test(network) ? "metro" : "surface",
      color: r.get("route_color"),
    };
  });
  const routeIndex = new Map(routes.map((r, i) => [r.id, i]));

  const calendarRows = rowsOf(zip, "calendar.txt", false);
  const dateRows = rowsOf(zip, "calendar_dates.txt", false);
  if (calendarRows.length === 0 && dateRows.length === 0) fail(drift("the feed has neither calendar.txt nor calendar_dates.txt"));
  const serviceIds = [...new Set([...calendarRows.map((r) => r.get("service_id")), ...dateRows.map((r) => r.get("service_id"))])];
  const services: Service[] = serviceIds.map((id) => {
    const c = calendarRows.find((r) => r.get("service_id") === id);
    const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
    const exceptions = dateRows.filter((r) => r.get("service_id") === id);
    return {
      id,
      weekdays: days.map((d) => c?.get(d) === "1"),
      start: c === undefined ? "" : isoDate(c.get("start_date")),
      end: c === undefined ? "" : isoDate(c.get("end_date")),
      added: new Set(exceptions.filter((r) => r.get("exception_type") === "1").map((r) => isoDate(r.get("date")))),
      removed: new Set(exceptions.filter((r) => r.get("exception_type") === "2").map((r) => isoDate(r.get("date")))),
    };
  });
  const serviceIndex = new Map(services.map((s, i) => [s.id, i]));

  const tripRows = rowsOf(zip, "trips.txt", true);
  const tripIndex = new Map<string, number>();
  const tripRefs = tripRows.map((r, i) => {
    tripIndex.set(r.get("trip_id"), i);
    return {
      id: r.get("trip_id"),
      route: routeIndex.get(r.get("route_id")) ?? -1,
      service: serviceIndex.get(r.get("service_id")) ?? -1,
      headsign: displayName(r.get("trip_headsign")),
      direction: Number(r.get("direction_id") || "0"),
      shape: r.get("shape_id"),
    };
  });

  // Stop times: two passes over the text, counting per trip and then filling
  // each trip's slice, so the file's order does not matter and nothing but
  // the typed arrays is kept.
  const stopTimesData = zip.read("stop_times.txt") ?? fail(drift("the feed has no stop_times.txt"));
  const text = stopTimesData.toString("utf8");
  const counts = new Int32Array(tripRefs.length);
  let columnsOf: Columns | undefined;
  // Whether any row gives shape_dist_traveled: the Bucharest feed has the column and leaves it empty.
  let anyDistance = false;
  eachRow(text, (fields, columns) => {
    columnsOf ??= columns;
    const t = tripIndex.get(fields[columns.index("trip_id")] ?? "");
    if (t !== undefined) counts[t] = (counts[t] ?? 0) + 1;
    if (!anyDistance && (fields[columns.index("shape_dist_traveled")] ?? "").trim() !== "") anyDistance = true;
  });
  const firsts = new Int32Array(tripRefs.length);
  let total = 0;
  for (let t = 0; t < counts.length; t += 1) {
    firsts[t] = total;
    total += counts[t] ?? 0;
  }
  const stop = new Int32Array(total);
  const arrival = new Int32Array(total);
  const departure = new Int32Array(total);
  const sequence = new Int32Array(total);
  // shape_dist_traveled, NaN where empty; read only to place untimed stops, then dropped.
  const travelled = anyDistance ? new Float64Array(total) : undefined;
  const filled = new Int32Array(tripRefs.length);
  const c = columnsOf;
  if (c !== undefined) {
    const [tripAt, arrAt, depAt, stopAt, seqAt] = ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"].map((n) => c.index(n));
    const distAt = c.index("shape_dist_traveled");
    if ([tripAt, arrAt, depAt, stopAt, seqAt].some((k) => k === -1)) fail(drift("stop_times.txt lacks one of trip_id, arrival_time, departure_time, stop_id, stop_sequence"));
    eachRow(text, (fields) => {
      const t = tripIndex.get(fields[tripAt ?? 0] ?? "");
      if (t === undefined) return;
      const at = (firsts[t] ?? 0) + (filled[t] ?? 0);
      filled[t] = (filled[t] ?? 0) + 1;
      stop[at] = stopIndex.get((fields[stopAt ?? 0] ?? "").trim()) ?? -1;
      const arr = secondsOfGtfsTime(fields[arrAt ?? 0] ?? "");
      const dep = secondsOfGtfsTime(fields[depAt ?? 0] ?? "");
      arrival[at] = arr ?? dep ?? -1;
      departure[at] = dep ?? arr ?? -1;
      sequence[at] = Number(fields[seqAt ?? 0]);
      if (travelled !== undefined) {
        const d = (fields[distAt] ?? "").trim();
        travelled[at] = d === "" ? Number.NaN : Number(d);
      }
    });
  }
  const untimed = (first: number, count: number): boolean => {
    for (let k = first; k < first + count; k += 1) if ((departure[k] ?? -1) < 0) return true;
    return false;
  };
  const trips: Trip[] = tripRefs.map((t, i) => {
    const first = firsts[i] ?? 0;
    const count = counts[i] ?? 0;
    sortSlice(first, count, sequence, travelled === undefined ? [stop, arrival, departure] : [stop, arrival, departure, travelled]);
    return { id: t.id, route: t.route, service: t.service, headsign: t.headsign, direction: t.direction, first, count };
  });

  // Untimed stops get times by distance: the shapes are read only for the trips that need them.
  const gapped = trips.map((t, i) => (untimed(t.first, t.count) ? i : -1)).filter((i) => i !== -1);
  const wanted = new Set(gapped.map((i) => tripRefs[i]?.shape ?? "").filter((id) => id !== ""));
  const shapes = wanted.size === 0 ? new Map<string, Point[]>() : shapesOf(zip, wanted);
  const distances = new Map<string, readonly number[]>();
  for (const i of gapped) {
    const { first, count } = trips[i] as Trip;
    const own = travelled === undefined ? undefined : Array.from(travelled.subarray(first, first + count));
    const along = (): readonly number[] => {
      const shapeId = tripRefs[i]?.shape ?? "";
      const stopIds = Array.from(stop.subarray(first, first + count));
      const key = `${shapeId}|${stopIds.join(",")}`;
      const known = distances.get(key);
      if (known !== undefined) return known;
      const points = stopIds.map((s) => stops[s] ?? { lat: Number.NaN, lon: Number.NaN });
      const shape = shapes.get(shapeId);
      const computed = (shape === undefined ? undefined : distancesAlongShape(shape, points)) ?? distancesBetweenStops(points);
      distances.set(key, computed);
      return computed;
    };
    const d = own !== undefined && usableDistances(own) ? own : along();
    fillTimes(arrival, departure, first, count, (position) => d[position]);
  }

  const pathways: Pathway[] = rowsOf(zip, "pathways.txt", false).map((r) => ({
    from: stopIndex.get(r.get("from_stop_id")) ?? -1,
    to: stopIndex.get(r.get("to_stop_id")) ?? -1,
    mode: Number(r.get("pathway_mode")),
    bidirectional: r.get("is_bidirectional") === "1",
    seconds: optionalNumber(r.get("traversal_time")),
  }));
  const transfers: Transfer[] = rowsOf(zip, "transfers.txt", false).map((r) => ({
    from: stopIndex.get(r.get("from_stop_id")) ?? -1,
    to: stopIndex.get(r.get("to_stop_id")) ?? -1,
    type: Number(r.get("transfer_type") || "0"),
    minSeconds: optionalNumber(r.get("min_transfer_time")),
  }));
  const levels = new Map(rowsOf(zip, "levels.txt", false).map((r) => [r.get("level_id"), { index: Number(r.get("level_index")), name: r.get("level_name") }]));
  const amenities = rowsOf(zip, "stop_amenities.txt", false).map((r) => ({
    stop: stopIndex.get(r.get("stop_id")) ?? -1,
    type: r.get("amenity_type"),
    available: r.get("amenity_status") !== "0",
  }));

  const products: FareProduct[] = rowsOf(zip, "fare_products.txt", false).map((r) => ({
    id: r.get("fare_product_id"),
    name: r.get("fare_product_name"),
    amount: r.get("amount"),
    currency: r.get("currency"),
    media: r.get("fare_media_id"),
  }));
  const media: FareMedia[] = rowsOf(zip, "fare_media.txt", false).map((r) => ({ id: r.get("fare_media_id"), name: r.get("fare_media_name"), type: Number(r.get("fare_media_type")) }));
  const legRules: FareLegRule[] = rowsOf(zip, "fare_leg_rules.txt", false).map((r) => ({ group: r.get("leg_group_id"), network: r.get("network_id"), product: r.get("fare_product_id") }));
  const transferRules: FareTransferRule[] = rowsOf(zip, "fare_transfer_rules.txt", false).map((r) => ({
    from: r.get("from_leg_group_id"),
    to: r.get("to_leg_group_id"),
    transferCount: optionalNumber(r.get("transfer_count")),
    durationLimit: optionalNumber(r.get("duration_limit")),
    durationLimitType: optionalNumber(r.get("duration_limit_type")),
    fareTransferType: Number(r.get("fare_transfer_type") || "0"),
  }));

  const attributions: Attribution[] = rowsOf(zip, "attributions.txt", false).map((r) => ({
    organization: r.get("organization_name"),
    role: [r.get("is_producer") === "1" ? "producer" : "", r.get("is_operator") === "1" ? "operator" : "", r.get("is_authority") === "1" ? "authority" : ""].filter((x) => x !== ""),
    url: r.get("attribution_url"),
  }));

  const info = rowsOf(zip, "feed_info.txt", false)[0];
  const starts = services.map((s) => s.start).filter((d) => d !== "");
  const ends = services.map((s) => s.end).filter((d) => d !== "");
  const added = services.flatMap((s) => [...s.added]);
  return {
    info: {
      publisher: info?.get("feed_publisher_name") ?? "",
      publisherUrl: info?.get("feed_publisher_url") ?? "",
      version: info?.get("feed_version") ?? "",
      start: isoDate(info?.get("feed_start_date") ?? "") || [...starts, ...added].sort()[0] || "",
      end: isoDate(info?.get("feed_end_date") ?? "") || [...ends, ...added].sort().at(-1) || "",
    },
    agencies,
    routes,
    stops,
    services,
    trips,
    stopTimes: { stop, arrival, departure, sequence },
    pathways,
    transfers,
    levels,
    amenities,
    fares: { products, media, legRules, transferRules, routeNetworks },
    attributions,
  };
};

/** Insertion sort of one trip's slice by stop_sequence: slices are short and almost always in order already. */
const sortSlice = (first: number, count: number, key: Int32Array, arrays: readonly (Int32Array | Float64Array)[]): void => {
  for (let i = first + 1; i < first + count; i += 1) {
    for (let j = i; j > first && (key[j - 1] ?? 0) > (key[j] ?? 0); j -= 1) {
      for (const a of [key, ...arrays]) {
        const x = a[j] ?? 0;
        a[j] = a[j - 1] ?? 0;
        a[j - 1] = x;
      }
    }
  }
};

/** A trip's own shape_dist_traveled is used only when every stop has one, they never decrease, and the trip covers some distance. */
const usableDistances = (d: readonly number[]): boolean => d.every(Number.isFinite) && d.every((x, k) => k === 0 || x >= (d[k - 1] ?? x)) && (d.at(-1) ?? 0) > (d[0] ?? 0);

/** The points of the shapes named, in shape_pt_sequence order; the rows of other shapes are passed over as they are read. */
const shapesOf = (zip: Zip, wanted: ReadonlySet<string>): Map<string, Point[]> => {
  const data = zip.read("shapes.txt");
  const byShape = new Map<string, { sequence: number; lat: number; lon: number }[]>();
  if (data === undefined) return new Map();
  eachRow(data.toString("utf8"), (fields, columns) => {
    const id = (fields[columns.index("shape_id")] ?? "").trim();
    if (!wanted.has(id)) return;
    const value = (name: string): number => Number((fields[columns.index(name)] ?? "").trim());
    const list = byShape.get(id) ?? [];
    list.push({ sequence: value("shape_pt_sequence"), lat: value("shape_pt_lat"), lon: value("shape_pt_lon") });
    byShape.set(id, list);
  });
  return new Map([...byShape].map(([id, points]) => [id, points.sort((a, b) => a.sequence - b.sequence).map(({ lat, lon }) => ({ lat, lon }))]));
};

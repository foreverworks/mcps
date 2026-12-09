import { metresBetween } from "./network.js";

/**
 * Times for the stops a timetable leaves blank. GTFS lets a trip give times
 * only at its timepoints; the stops between get theirs in proportion to the
 * distance travelled, as the reference asks of a consumer. The distance comes
 * from the feed's own shape_dist_traveled when it has one, else from the
 * trip's shape (each stop placed on the line the vehicle follows), else from
 * the straight lines between the stops; when none gives a usable distance,
 * time is spread evenly by stop count. Pure.
 *
 * TPBI GTFS 6.41.1 (November 2026) gives a metro trip times at about half of
 * its stations and leaves shape_dist_traveled empty, so the shape decides
 * most metro times between timepoints.
 */

export type Point = { readonly lat: number; readonly lon: number };

/** A stop farther than this from its trip's shape means the shape is not that trip's line. */
export const SHAPE_MATCH_METRES = 300;

/** Metres east and north of a reference latitude: flat enough over a city. */
const planar = (lat0: number): ((p: Point) => readonly [number, number]) => {
  const k = (Math.PI / 180) * 6_371_000;
  const c = Math.cos(lat0 * (Math.PI / 180));
  return (p) => [p.lon * k * c, p.lat * k];
};

/**
 * Each stop's distance along a shape, in metres from its first point, the
 * stops taken in order: the placement with the least total distance from the
 * stops to the line that never goes backwards, so a line that loops or runs
 * back past an earlier stop does not pull a stop out of order. Undefined when
 * the shape has fewer than two points or a stop lies farther than
 * SHAPE_MATCH_METRES from it.
 */
export const distancesAlongShape = (shape: readonly Point[], stops: readonly Point[]): number[] | undefined => {
  if (shape.length < 2 || stops.length === 0) return undefined;
  // A stop or shape point without a position matches nothing.
  if ([...shape, ...stops].some((p) => !Number.isFinite(p.lat) || !Number.isFinite(p.lon))) return undefined;
  const xy = planar(shape[0]?.lat ?? 0);
  const pts = shape.map(xy);
  const segments = pts.length - 1;
  const start = new Float64Array(pts.length);
  for (let s = 0; s < segments; s += 1) {
    const [ax, ay] = pts[s] ?? [0, 0];
    const [bx, by] = pts[s + 1] ?? [0, 0];
    start[s + 1] = (start[s] ?? 0) + Math.hypot(bx - ax, by - ay);
  }
  // For each stop and segment: how far the stop is from it, and where on the line its foot falls.
  const gap = stops.map(() => new Float64Array(segments));
  const along = stops.map(() => new Float64Array(segments));
  stops.forEach((stop, k) => {
    const [px, py] = xy(stop);
    for (let s = 0; s < segments; s += 1) {
      const [ax, ay] = pts[s] ?? [0, 0];
      const [bx, by] = pts[s + 1] ?? [0, 0];
      const dx = bx - ax;
      const dy = by - ay;
      const length2 = dx * dx + dy * dy;
      const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2));
      (gap[k] as Float64Array)[s] = Math.hypot(ax + t * dx - px, ay + t * dy - py);
      (along[k] as Float64Array)[s] = (start[s] ?? 0) + t * Math.sqrt(length2);
    }
  });
  // Least total gap with stops that never go backwards: on a later segment than the stop before, or further along the same one.
  const cost = stops.map(() => new Float64Array(segments));
  const from = stops.map(() => new Int32Array(segments));
  for (let k = 0; k < stops.length; k += 1) {
    let earlier = Infinity;
    let earlierAt = 0;
    for (let s = 0; s < segments; s += 1) {
      const same = k > 0 && (along[k]?.[s] ?? 0) >= (along[k - 1]?.[s] ?? 0) ? (cost[k - 1]?.[s] ?? Infinity) : Infinity;
      const before = k === 0 ? 0 : Math.min(earlier, same);
      (cost[k] as Float64Array)[s] = before + (gap[k]?.[s] ?? Infinity);
      (from[k] as Int32Array)[s] = same <= earlier ? s : earlierAt;
      if (k > 0 && (cost[k - 1]?.[s] ?? Infinity) < earlier) {
        earlier = cost[k - 1]?.[s] ?? Infinity;
        earlierAt = s;
      }
    }
  }
  let s = 0;
  const last = cost[stops.length - 1] ?? new Float64Array();
  for (let i = 1; i < segments; i += 1) if ((last[i] ?? Infinity) < (last[s] ?? Infinity)) s = i;
  const chosen = new Array<number>(stops.length);
  for (let k = stops.length - 1; k >= 0; k -= 1) {
    chosen[k] = s;
    s = from[k]?.[s] ?? 0;
  }
  const out: number[] = [];
  for (let k = 0; k < stops.length; k += 1) {
    const at = chosen[k] ?? 0;
    if (!((gap[k]?.[at] ?? Infinity) <= SHAPE_MATCH_METRES)) return undefined;
    out.push(Math.max(out[k - 1] ?? 0, along[k]?.[at] ?? 0));
  }
  return out;
};

/** Each stop's distance from the first, along the straight lines between consecutive stops. */
export const distancesBetweenStops = (stops: readonly Point[]): number[] => {
  const out: number[] = [];
  stops.forEach((p, k) => {
    const prev = stops[k - 1];
    out.push(prev === undefined ? 0 : (out[k - 1] ?? 0) + metresBetween(prev.lat, prev.lon, p.lat, p.lon));
  });
  return out;
};

/**
 * Fills the stops of one trip that have no time (departure below 0) between
 * the timed ones around them, in place: in proportion to `distance` when it
 * never falls across the gap and the gap covers some distance (two stops at
 * one place share a time), else evenly by stop count. Stops before the
 * first or after the last timed one stay untimed.
 */
export const fillTimes = (arrival: Int32Array, departure: Int32Array, first: number, count: number, distance: ((position: number) => number | undefined) | undefined): void => {
  let last = -1;
  for (let i = first; i < first + count; i += 1) {
    if ((departure[i] ?? -1) < 0) continue;
    if (last !== -1 && i - last > 1) {
      const from = departure[last] ?? 0;
      const to = arrival[i] ?? from;
      const d = Array.from({ length: i - last + 1 }, (_, k) => distance?.(last + k - first));
      const byDistance = d.every((x, k) => x !== undefined && Number.isFinite(x) && (k === 0 || x >= (d[k - 1] ?? Infinity))) && (d.at(-1) ?? 0) > (d[0] ?? 0);
      for (let k = last + 1; k < i; k += 1) {
        const share = byDistance ? ((d[k - last] ?? 0) - (d[0] ?? 0)) / ((d[i - last] ?? 0) - (d[0] ?? 0)) : (k - last) / (i - last);
        const t = Math.round(from + (to - from) * share);
        arrival[k] = t;
        departure[k] = t;
      }
    }
    last = i;
  }
};

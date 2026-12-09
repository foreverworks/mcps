import type { TripUpdatesPort } from "../app/ports.js";
import type { StopTimeEvent, StopTimeUpdate, TripUpdate } from "../domain/realtime.js";
import { readFeed, sharedFor } from "./live.js";
import { all, type Field, fieldsOf, one, text } from "./protobuf.js";

/**
 * Trip updates in GTFS-Realtime (FeedMessage, entity.trip_update), as the
 * transport authority publishes them for the whole region: for each trip
 * under way or about to start, the predicted arrival and departure at the
 * stops still ahead. Read at most once a minute, like the service alerts.
 *
 * As read in December 2026, TPBI's feed covers STB's surface lines and the
 * Ilfov operators, gives absolute times (no delays) with stop_sequence and
 * stop_id on every stop, drops the stops a vehicle has served, and carries no
 * metro trip.
 */

/** TripDescriptor.ScheduleRelationship as gtfs-realtime.proto numbers it: 4 is unused and REPLACEMENT (5) is deprecated. */
const TRIP_RELATIONSHIPS: ReadonlyMap<number, TripUpdate["relationship"]> = new Map([
  [0, "scheduled"],
  [1, "added"],
  [2, "unscheduled"],
  [3, "canceled"],
  [5, "replacement"],
  [6, "duplicated"],
  [7, "deleted"],
  [8, "new"],
]);
const STOP_RELATIONSHIPS: readonly StopTimeUpdate["relationship"][] = ["scheduled", "skipped", "no_data", "unscheduled"];

const EMPTY = new Uint8Array();
const sub = (fields: readonly Field[], number: number): Field[] => fieldsOf(one(fields, number)?.bytes ?? EMPTY);

const eventOf = (field: Field | undefined): StopTimeEvent | undefined => {
  if (field?.bytes === undefined) return undefined;
  const f = fieldsOf(field.bytes);
  const time = one(f, 2)?.varint;
  const delay = one(f, 1)?.int32;
  return time === undefined && delay === undefined ? undefined : { time: time === 0 ? undefined : time, delay };
};

/** GTFS-RT dates are YYYYMMDD. */
const isoDate = (gtfs: string): string | undefined => (/^\d{8}$/.test(gtfs) ? `${gtfs.slice(0, 4)}-${gtfs.slice(4, 6)}-${gtfs.slice(6, 8)}` : undefined);

export const tripUpdatesOf = (message: Uint8Array): { readonly timestamp: number | undefined; readonly updates: readonly TripUpdate[] } => {
  const top = fieldsOf(message);
  const header = sub(top, 1);
  const updates: TripUpdate[] = [];
  for (const entity of all(top, 2)) {
    const e = fieldsOf(entity.bytes ?? EMPTY);
    const body = one(e, 3)?.bytes;
    if (body === undefined || one(e, 2)?.varint === 1) continue;
    const u = fieldsOf(body);
    const trip = sub(u, 1);
    const tripId = text(one(trip, 1)?.bytes);
    if (tripId === "") continue;
    updates.push({
      tripId,
      routeId: text(one(trip, 5)?.bytes) || undefined,
      startDate: isoDate(text(one(trip, 3)?.bytes)),
      relationship: TRIP_RELATIONSHIPS.get(one(trip, 4)?.varint ?? 0) ?? "scheduled",
      timestamp: one(u, 4)?.varint,
      delay: one(u, 5)?.int32,
      stops: all(u, 2).map((s) => {
        const f = fieldsOf(s.bytes ?? EMPTY);
        return {
          sequence: one(f, 1)?.varint,
          stopId: text(one(f, 4)?.bytes) || undefined,
          arrival: eventOf(one(f, 2)),
          departure: eventOf(one(f, 3)),
          relationship: STOP_RELATIONSHIPS[one(f, 5)?.varint ?? 0] ?? "scheduled",
        };
      }),
    });
  }
  return { timestamp: one(header, 3)?.varint, updates };
};

export const TRIP_UPDATES_URL = "https://gtfs.tpbi.ro/api/gtfs-rt/tripUpdates";
const FRESH_MS = 60_000;

export type TripUpdatesOptions = { readonly url?: string; readonly fetch?: typeof fetch; readonly userAgent?: string };

export const makeTripUpdates = (now: () => number, { url = TRIP_UPDATES_URL, ...rest }: TripUpdatesOptions = {}): TripUpdatesPort => ({
  snapshot: sharedFor(now, FRESH_MS, async () => {
    const parsed = tripUpdatesOf(await readFeed("the live trip updates", { url, ...rest }));
    const trips = new Map<string, TripUpdate[]>();
    for (const u of parsed.updates) trips.set(u.tripId, [...(trips.get(u.tripId) ?? []), u]);
    return { fetchedAt: now(), feedTimestamp: parsed.timestamp, trips, routes: new Set(parsed.updates.map((u) => u.routeId).filter((r) => r !== undefined)) };
  }),
});

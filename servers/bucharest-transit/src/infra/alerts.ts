import type { Alert, AlertsPort } from "../app/ports.js";
import { readFeed, sharedFor } from "./live.js";
import { all, fieldsOf, one, text } from "./protobuf.js";

/**
 * Service alerts in GTFS-Realtime (FeedMessage, entity.alert), as the
 * transport authority publishes them for the whole region. The feed is
 * read at most once a minute; every caller in that minute shares one read.
 */

const CAUSES = ["", "unknown", "other", "technical problem", "strike", "demonstration", "accident", "holiday", "weather", "maintenance", "construction", "police activity", "medical emergency"];
const EFFECTS = ["", "no service", "reduced service", "significant delays", "detour", "additional service", "modified service", "other", "unknown", "stop moved", "no effect", "accessibility issue"];
const SEVERITIES = ["", "unknown", "info", "warning", "severe"];

/** A TranslatedString: language to text; an untagged translation is "". */
const translated = (bytes: Uint8Array | undefined): Record<string, string> => {
  if (bytes === undefined) return {};
  const out: Record<string, string> = {};
  for (const t of all(fieldsOf(bytes), 1)) {
    const f = fieldsOf(t.bytes ?? new Uint8Array());
    out[text(one(f, 2)?.bytes)] = text(one(f, 1)?.bytes);
  }
  return out;
};

export const alertsOf = (message: Uint8Array): { readonly timestamp: number | undefined; readonly alerts: readonly Alert[] } => {
  const top = fieldsOf(message);
  const header = fieldsOf(one(top, 1)?.bytes ?? new Uint8Array());
  const alerts: Alert[] = [];
  for (const entity of all(top, 2)) {
    const e = fieldsOf(entity.bytes ?? new Uint8Array());
    const body = one(e, 5)?.bytes;
    if (body === undefined || one(e, 2)?.varint === 1) continue;
    const a = fieldsOf(body);
    alerts.push({
      id: text(one(e, 1)?.bytes),
      cause: CAUSES[one(a, 6)?.varint ?? 0] ?? "",
      effect: EFFECTS[one(a, 7)?.varint ?? 0] ?? "",
      severity: SEVERITIES[one(a, 14)?.varint ?? 0] ?? "",
      header: translated(one(a, 10)?.bytes),
      description: translated(one(a, 11)?.bytes),
      url: translated(one(a, 8)?.bytes),
      periods: all(a, 1).map((p) => {
        const f = fieldsOf(p.bytes ?? new Uint8Array());
        return { start: one(f, 1)?.varint, end: one(f, 2)?.varint };
      }),
      informed: all(a, 5).map((s) => {
        const f = fieldsOf(s.bytes ?? new Uint8Array());
        const trip = fieldsOf(one(f, 4)?.bytes ?? new Uint8Array());
        return {
          agency: text(one(f, 1)?.bytes) || undefined,
          route: text(one(f, 2)?.bytes) || text(one(trip, 5)?.bytes) || undefined,
          stop: text(one(f, 5)?.bytes) || undefined,
          trip: text(one(trip, 1)?.bytes) || undefined,
        };
      }),
    });
  }
  return { timestamp: one(header, 3)?.varint, alerts };
};

export const ALERTS_URL = "https://gtfs.tpbi.ro/api/gtfs-rt/serviceAlerts";
const FRESH_MS = 60_000;

export type AlertsOptions = { readonly url?: string; readonly fetch?: typeof fetch; readonly userAgent?: string };

export const makeAlerts = (now: () => number, { url = ALERTS_URL, ...rest }: AlertsOptions = {}): AlertsPort => ({
  snapshot: sharedFor(now, FRESH_MS, async () => {
    const parsed = alertsOf(await readFeed("the service alerts", { url, ...rest }));
    return { fetchedAt: now(), feedTimestamp: parsed.timestamp, alerts: parsed.alerts };
  }),
});

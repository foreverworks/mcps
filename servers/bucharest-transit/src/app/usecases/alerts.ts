import type { Deps } from "../ports.js";
import { routeFor } from "./common.js";
import { stopIdsOf } from "./places.js";

const local = (timeZone: string, seconds: number | undefined): string | undefined =>
  seconds === undefined || seconds === 0
    ? undefined
    : new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(seconds * 1000)).replace(" ", "T");

export const alerts = async (deps: Deps, a: { line?: string | undefined; station?: string | undefined; include_upcoming: boolean; limit: number }): Promise<Record<string, unknown>> => {
  const [loaded, snapshot] = await Promise.all([deps.feed.loaded(), deps.alerts.snapshot()]);
  const { feed } = loaded;
  const routeIds = a.line === undefined ? undefined : new Set([feed.routes[routeFor(loaded, a.line)]?.id ?? ""]);
  const stopIds = a.station === undefined ? undefined : stopIdsOf(loaded, a.station);
  const nowSeconds = Math.floor(deps.now() / 1000);
  const byRoute = new Map(feed.routes.map((r) => [r.id, r]));
  const byStop = new Map(feed.stops.map((s) => [s.id, s]));

  const list = snapshot.alerts
    .map((alert) => {
      const active = alert.periods.length === 0 || alert.periods.some((p) => (p.start ?? 0) <= nowSeconds && (p.end === undefined || p.end === 0 || p.end >= nowSeconds));
      const upcoming = !active && alert.periods.some((p) => (p.start ?? 0) > nowSeconds);
      return { alert, active, upcoming };
    })
    .filter(({ active, upcoming }) => active || (a.include_upcoming && upcoming))
    .filter(({ alert }) => routeIds === undefined || alert.informed.some((e) => e.route !== undefined && routeIds.has(e.route)))
    .filter(({ alert }) => stopIds === undefined || alert.informed.some((e) => e.stop !== undefined && stopIds.has(e.stop)));

  return {
    alerts: list.slice(0, a.limit).map(({ alert, active }) => {
      const lines = [...new Set(alert.informed.map((e) => byRoute.get(e.route ?? "")?.shortName).filter((x) => x !== undefined))];
      const stops = [...new Set(alert.informed.map((e) => byStop.get(e.stop ?? "")?.name).filter((x) => x !== undefined))];
      const operators = [...new Set(alert.informed.map((e) => feed.agencies.find((g) => g.id === e.agency)?.name).filter((x) => x !== undefined))];
      return {
        id: alert.id,
        in_effect_now: active,
        header: alert.header,
        ...(Object.keys(alert.description).length > 0 ? { description: alert.description } : {}),
        ...(alert.effect ? { effect: alert.effect } : {}),
        ...(alert.cause ? { cause: alert.cause } : {}),
        ...(alert.severity ? { severity: alert.severity } : {}),
        ...(lines.length > 0 ? { lines } : {}),
        ...(stops.length > 0 ? { stops } : {}),
        ...(operators.length > 0 ? { operators } : {}),
        periods: alert.periods.map((p) => ({ from: local(deps.timeZone, p.start), until: local(deps.timeZone, p.end) })),
        ...(Object.keys(alert.url).length > 0 ? { url: Object.values(alert.url)[0] } : {}),
      };
    }),
    matching: list.length,
    published: snapshot.alerts.length,
    read_at: new Date(snapshot.fetchedAt).toISOString(),
    source: "the transport authority's GTFS-Realtime service alerts, read live (at most once a minute)",
  };
};

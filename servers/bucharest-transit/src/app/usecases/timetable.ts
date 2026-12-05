import { activeOn, dayTypes, validityOf } from "../../domain/calendar.js";
import { fail, notFound } from "../../domain/errors.js";
import { departuresFrom, directionsOf, headwaysAt } from "../../domain/schedule.js";
import type { Deps } from "../ports.js";
import { checkedDate, clock, lanesFor, lineOut, routeFor, sourceOf, stamp, startOf, todayOf, whereOf } from "./common.js";

/** Warn this many days before the feed's calendar ends. */
export const EXPIRY_WARNING_DAYS = 21;

export const health = async (deps: Deps): Promise<Record<string, unknown>> => {
  const loaded = await deps.feed.loaded();
  const { feed, source } = loaded;
  const validity = validityOf(feed, todayOf(deps));
  const perAgency = feed.agencies.map((agency) => {
    const routes = feed.routes.map((r, i) => ({ r, i })).filter(({ r }) => r.agency === agency.id);
    const ids = new Set(routes.map(({ i }) => i));
    return { operator: agency.name, lines: routes.length, trips: feed.trips.filter((t) => ids.has(t.route)).length };
  });
  const expiring = validity.daysLeft < EXPIRY_WARNING_DAYS;
  return {
    ok: validity.daysLeft >= 0,
    feed: {
      version: feed.info.version,
      publisher: feed.info.publisher,
      valid_from: validity.from,
      valid_to: validity.to,
      days_left: validity.daysLeft,
      ...(source.origin === "download" ? { url: source.url, etag: source.etag, last_modified: source.lastModified } : { from_file: true }),
      bytes: source.bytes,
      fetched_at: new Date(source.fetchedAt).toISOString(),
      checked_at: new Date(source.checkedAt).toISOString(),
    },
    ...(validity.daysLeft < 0
      ? { warning: `the timetable ended on ${validity.to}: no newer feed has been published or downloaded, so answers are about a calendar that is over` }
      : expiring
        ? { warning: `the timetable ends on ${validity.to}, in ${validity.daysLeft} days, and no newer feed is in use yet; the server looks for one every day now` }
        : {}),
    ...(loaded.stale !== undefined ? { stale: loaded.stale } : {}),
    operators: perAgency,
    stops: loaded.network.boardable.reduce((a, b) => a + b, 0),
    places: loaded.places.length,
    attribution: feed.attributions.map((x) => `${x.organization} (${x.role.join(", ")})`).join("; "),
    source: sourceOf(loaded),
  };
};

export const departures = async (
  deps: Deps,
  a: { station: string; date?: string | undefined; time?: string | undefined; line?: string | undefined; window_minutes: number; limit: number },
): Promise<Record<string, unknown>> => {
  const loaded = await deps.feed.loaded();
  const date = checkedDate(deps, loaded, a.date);
  const from = startOf(deps, date, a.time);
  const where = whereOf(loaded, a.station, "station");
  const route = a.line === undefined ? undefined : routeFor(loaded, a.line);
  const { feed, network } = loaded;
  const stops = [...new Set(where.endpoints.map((e) => e.stop))];
  const keep = (p: number): boolean => route === undefined || network.patterns[p]?.route === route;
  let list = departuresFrom(network, stops, lanesFor(loaded, date), from, from + a.window_minutes * 60, keep);
  let note: string | undefined;
  if (list.length === 0) {
    // After the last departure: say when the next one is, up to a day ahead.
    list = departuresFrom(network, stops, lanesFor(loaded, date), from, from + 86_400, keep).slice(0, Math.min(a.limit, 5));
    note =
      list.length === 0
        ? "nothing leaves from here in the next 24 hours"
        : `nothing leaves in the next ${a.window_minutes} minutes; these are the next departures after that`;
  }
  return {
    station: where.name,
    from: stamp(date, from),
    departures: list.slice(0, a.limit).map((d) => {
      const pattern = network.patterns[d.pattern];
      const route = feed.routes[pattern?.route ?? -1];
      const stop = feed.stops[d.stop];
      return {
        time: stamp(date, d.time),
        in_minutes: Math.round((d.time - from) / 60),
        ...(route === undefined ? {} : lineOut(loaded, route)),
        towards: feed.trips[d.trip]?.headsign || pattern?.headsign,
        from: stop?.name,
        ...(stop?.platformCode ? { platform: stop.platformCode } : {}),
      };
    }),
    ...(note === undefined ? {} : { note }),
    source: `${sourceOf(loaded)}; scheduled times, not live`,
  };
};

export const line = async (deps: Deps, a: { line: string; date?: string | undefined }): Promise<Record<string, unknown>> => {
  const loaded = await deps.feed.loaded();
  const { feed, network } = loaded;
  const index = routeFor(loaded, a.line);
  const route = feed.routes[index] ?? fail(notFound(`no line "${a.line}"`));
  const date = a.date === undefined ? todayOf(deps) : checkedDate(deps, loaded, a.date);
  const directions = directionsOf(network, index);
  const days = dayTypes(date).filter((d) => d.date <= feed.info.end);
  return {
    ...lineOut(loaded, route),
    name: route.longName,
    ...(route.color ? { color: `#${route.color}` } : {}),
    directions: directions.map((d) => ({
      towards: d.headsign,
      stops: d.stops.map((s, k) => ({ name: feed.stops[s]?.name, id: feed.stops[s]?.id, minutes: d.minutes[k] })),
      ...(d.variants.length > 0 ? { variants: d.variants.map((v) => ({ towards: v.headsign, stops: v.stops, trips_a_week_cycle: v.trips })) } : {}),
      frequency: Object.fromEntries(
        days.map((day) => {
          const h = headwaysAt(network, index, d.direction, d.stops[0] ?? -1, activeOn(feed, day.date));
          return [
            day.name,
            h.first === undefined
              ? { date: day.date, runs: false }
              : {
                  date: day.date,
                  from: feed.stops[d.stops[0] ?? -1]?.name,
                  first: clock(h.first),
                  last: clock(h.last ?? h.first),
                  every: h.bands.map((b) => ({ when: b.band, departures: b.departures, ...(b.typicalMinutes === undefined ? {} : { typical_minutes: b.typicalMinutes, range_minutes: [b.minMinutes, b.maxMinutes] }) })),
                },
          ];
        }),
      ),
    })),
    source: sourceOf(loaded),
  };
};


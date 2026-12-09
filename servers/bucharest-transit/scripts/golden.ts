/**
 * Golden journeys on the real Bucharest feed, checked against its own
 * timetable. The feed carries no licence that allows copying it into this
 * repository, so this runs on a copy you download:
 *
 *   curl -o /tmp/bucharest.zip https://gtfs.tpbi.ro/regional/BUCHAREST-REGION.zip
 *   npx tsx scripts/golden.ts /tmp/bucharest.zip
 *
 * It plans on the next Monday inside the feed's calendar, so it keeps working
 * across feed versions; a renamed station or a closed line fails it, which is
 * the point. It also fails when the feed has less than two weeks left, and
 * when a metro station the timetable leaves untimed is placed more than a
 * minute from where the distance travelled puts it.
 */
import { readFileSync } from "node:fs";

import { addDays } from "@foreverworks/mcp-kit";

import { station } from "../src/app/usecases/places.js";
import { route } from "../src/app/usecases/route.js";
import { health } from "../src/app/usecases/timetable.js";
import { buildDeps } from "../src/composition.js";
import { metresBetween } from "../src/domain/network.js";
import { openZip } from "../src/infra/zip.js";

type Leg = { kind: string; line?: string; mode?: string; from?: string; to?: string; departs?: string; arrives?: string; where?: string };
type Journey = { legs: Leg[]; minutes: number; transfers: number; departs: string; fare: { tickets: { product: string; rides: number[] }[] } };

const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`  ${ok ? "ok" : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

const main = async (): Promise<void> => {
  const file = process.argv[2];
  if (file === undefined) throw new Error("usage: npx tsx scripts/golden.ts <feed.zip>");
  const env = { BUCHAREST_TRANSIT_FEED_FILE: file };
  const probe = buildDeps({ env });
  const loaded = await probe.feed.loaded();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date());
  const start = today > loaded.feed.info.start ? today : loaded.feed.info.start;
  const monday = addDays(start, (8 - new Date(`${start}T00:00:00Z`).getUTCDay()) % 7);
  const deps = buildDeps({ env, now: () => Date.parse(`${monday}T08:00:00+02:00`) });
  console.log(`feed ${loaded.feed.info.version}, ${loaded.feed.info.start} to ${loaded.feed.info.end}; planning on ${monday}`);

  /** The feed's trip behind a ride: one of its line calling at its stops at the times given, or -1. */
  const tripOf = (leg: Leg): number => {
    const routeIndex = loaded.feed.routes.findIndex((r) => r.shortName === leg.line);
    const seconds = (text: string | undefined): number => {
      const [d, t] = (text ?? "").split("T");
      const [h, m] = (t ?? "").split(":").map(Number);
      return Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${monday}T00:00:00Z`)) / 1000) + (h ?? 0) * 3600 + (m ?? 0) * 60;
    };
    return loaded.feed.trips.findIndex((trip) => {
      if (trip.route !== routeIndex) return false;
      const at = (name: string | undefined, kind: "departure" | "arrival", time: number): boolean => {
        for (let k = trip.first; k < trip.first + trip.count; k += 1) {
          const t = loaded.feed.stopTimes[kind][k] ?? 0;
          if (loaded.feed.stops[loaded.feed.stopTimes.stop[k] ?? -1]?.name === name && [0, -86_400, 86_400].some((o) => Math.abs(t + o - time) < 60)) return true;
        }
        return false;
      };
      return at(leg.from, "departure", seconds(leg.departs)) && at(leg.to, "arrival", seconds(leg.arrives));
    });
  };
  /** Every ride must be a trip of the feed calling at its stops at the times given. */
  const consistent = (j: Journey): boolean => j.legs.filter((l) => l.kind === "ride").every((leg) => tripOf(leg) !== -1);
  const rides = (j: Journey): string[] => j.legs.filter((l) => l.kind === "ride").map((l) => l.line ?? "");
  const plan = async (a: Partial<Parameters<typeof route>[1]> & { from: string; to: string }): Promise<{ journeys: Journey[]; note?: string }> =>
    (await route(deps, { modes: "all", max_transfers: 3, limit: 3, ...a })) as unknown as { journeys: Journey[]; note?: string };

  const h = (await health(probe)) as { feed: { days_left: number } };
  check(h.feed.days_left >= 14, `the feed has ${h.feed.days_left} days left (at least 14)`);

  const pipera = (await plan({ from: "Pipera", to: "Tudor Arghezi", depart_at: "08:00" })).journeys[0];
  check(pipera !== undefined && rides(pipera).join() === "M2" && pipera.minutes > 20 && pipera.minutes < 40 && consistent(pipera), `Pipera to Tudor Arghezi: ${pipera ? `${rides(pipera).join("+")}, ${pipera.minutes} min` : "none"}`);

  const pantelimon = (await plan({ from: "Pantelimon", to: "Raul Doamnei", depart_at: "11:00", modes: "metro", limit: 1 })).journeys[0];
  check(
    pantelimon !== undefined && rides(pantelimon).join() === "M1,M5" && pantelimon.legs.some((l) => l.where === "inside the station") && pantelimon.fare.tickets.length === 1 && consistent(pantelimon),
    `Pantelimon to Râul Doamnei: ${pantelimon ? `${rides(pantelimon).join("+")}, ${pantelimon.minutes} min, ${pantelimon.fare.tickets.length} ticket` : "none"}`,
  );

  const gara = (await plan({ from: "Gara de Nord", to: "Piata Unirii", depart_at: "08:00" })).journeys;
  check(gara.length > 0 && (gara[0]?.minutes ?? 99) < 40 && gara.every(consistent), `Gara de Nord to Piața Unirii: ${gara.map((j) => `${rides(j).join("+")} ${j.minutes} min`).join("; ")}`);

  const airport = (await plan({ from: "Aeroport Baneasa", to: "Universitate", depart_at: "08:00", limit: 4 })).journeys;
  const mixed = airport.find((j) => j.legs.some((l) => l.mode === "metro") && j.legs.some((l) => l.mode === "bus" || l.mode === "tram"));
  check(mixed !== undefined && /integrat/i.test(mixed.fare.tickets[0]?.product ?? "") && consistent(mixed), `Aeroport Băneasa to Universitate mixes surface and metro: ${mixed ? rides(mixed).join("+") : "none"}`);

  const late = await plan({ from: "Piata Victoriei", to: "Piata Unirii", depart_at: "23:55", modes: "metro", max_transfers: 2, limit: 1 });
  check(late.journeys[0]?.departs.slice(0, 10) === addDays(monday, 1) && (late.note ?? "").includes("first journeys"), `after the last metro: ${late.journeys[0]?.departs}`);

  // Metro stations the timetable leaves untimed sit where the distance travelled puts them: within a minute of the time
  // spread by straight-line distance between the timed stations around them, worked out here from the raw stop_times.
  const metroTrips = [...new Set([pipera, pantelimon, ...gara].flatMap((j) => (j === undefined ? [] : j.legs.filter((l) => l.kind === "ride" && l.mode === "metro").map(tripOf))))].filter((t) => t !== -1);
  const wanted = new Set(metroTrips.map((t) => loaded.feed.trips[t]?.id ?? ""));
  const raw = new Map<string, { stop: string; time: string; sequence: number }[]>();
  const stopTimesText = openZip(readFileSync(file)).read("stop_times.txt")?.toString("utf8") ?? "";
  const header = (stopTimesText.slice(0, stopTimesText.indexOf("\n")) || "").trim().split(",");
  const col = (name: string): number => header.indexOf(name);
  for (const line of stopTimesText.split("\n")) {
    const f = line.trim().split(",");
    const id = f[col("trip_id")] ?? "";
    if (!wanted.has(id)) continue;
    raw.set(id, [...(raw.get(id) ?? []), { stop: f[col("stop_id")] ?? "", time: f[col("departure_time")] ?? "", sequence: Number(f[col("stop_sequence")]) }]);
  }
  const deviations: { station: string; seconds: number; byCount: number }[] = [];
  for (const t of metroTrips) {
    const trip = loaded.feed.trips[t];
    const rows = (raw.get(trip?.id ?? "") ?? []).sort((a, b) => a.sequence - b.sequence);
    if (trip === undefined || rows.length !== trip.count) continue;
    const point = (k: number): { lat: number; lon: number } => loaded.feed.stops[loaded.feed.stopTimes.stop[trip.first + k] ?? -1] ?? { lat: 0, lon: 0 };
    const along: number[] = [0];
    for (let k = 1; k < rows.length; k += 1) along.push((along[k - 1] ?? 0) + metresBetween(point(k - 1).lat, point(k - 1).lon, point(k).lat, point(k).lon));
    let last = -1;
    rows.forEach((r, k) => {
      if (r.time === "") return;
      if (last !== -1 && k - last > 1) {
        const from = loaded.feed.stopTimes.departure[trip.first + last] ?? 0;
        const to = loaded.feed.stopTimes.arrival[trip.first + k] ?? 0;
        for (let i = last + 1; i < k; i += 1) {
          const share = ((along[i] ?? 0) - (along[last] ?? 0)) / ((along[k] ?? 0) - (along[last] ?? 0));
          const estimate = from + (to - from) * share;
          const served = loaded.feed.stopTimes.departure[trip.first + i] ?? 0;
          const byCount = from + ((to - from) * (i - last)) / (k - last);
          deviations.push({ station: loaded.feed.stops[loaded.feed.stopTimes.stop[trip.first + i] ?? -1]?.name ?? "", seconds: Math.abs(served - estimate), byCount: Math.abs(byCount - estimate) });
        }
      }
      last = k;
    });
  }
  const worst = deviations.reduce((w, d) => (d.seconds > w.seconds ? d : w), { station: "none", seconds: 0, byCount: 0 });
  const worstByCount = Math.max(0, ...deviations.map((d) => d.byCount));
  check(
    deviations.length > 0 && worst.seconds <= 60,
    `${deviations.length} untimed metro stations on ${metroTrips.length} golden trips sit within a minute of the even-distance time (worst ${Math.round(worst.seconds)} s at ${worst.station}; by stop count it would be ${Math.round(worstByCount)} s)`,
  );

  const victoriei = (await station(deps, { station: "Piata Victoriei" })) as { platforms: { name: string; lines: string[] }[]; entrances?: unknown[] };
  const metroPlatforms = victoriei.platforms.filter((p) => p.lines.some((l) => l.startsWith("M")));
  const metroLines = [...new Set(metroPlatforms.flatMap((p) => p.lines))].sort();
  check(metroLines.join() === "M1,M2" && new Set(metroPlatforms.map((p) => p.name)).size === 2 && (victoriei.entrances?.length ?? 0) > 1, `Piața Victoriei: ${metroLines.join(", ")} on two halls, ${victoriei.entrances?.length ?? 0} entrances`);

  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  console.log("\ngolden: every check passed");
};

main().catch((error: unknown) => {
  console.error("golden failed:", error);
  process.exit(1);
});

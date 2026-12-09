/**
 * Live smoke test: drives the server as a real MCP client would, against the
 * published Bucharest feed and live alerts. Reads only.
 *
 *   npm run build -w @foreverworks/mcp-bucharest-transit
 *   npx tsx scripts/smoke.ts
 *   MCP_URL=http://127.0.0.1:<port>/mcp MCP_TOKEN_FILE=<token file> npx tsx scripts/smoke.ts
 *
 * Every tool once: health (which fails the run when the timetable has less
 * than two weeks left, so a feed that is not renewed is noticed in time),
 * find_station, route between two metro stations, station, line,
 * departures (at noon, and now with the live trip updates) and alerts; and a place that matches nothing, which must be
 * refused.
 */
import { connectSmoke, toolJson } from "@foreverworks/mcp-kit";

const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`  ${ok ? "ok" : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

const main = async (): Promise<void> => {
  const client = await connectSmoke({ name: "smoke" });
  const call = async (name: string, args: Record<string, unknown> = {}) => toolJson(await client.callTool({ name, arguments: args }));

  const { tools } = await client.listTools();
  console.log("tools:", tools.map((t) => t.name).join(", "));
  const health = await call("health");
  console.log("health:", JSON.stringify(health.feed), health.warning ?? "");
  check(health.ok === true, `feed ${health.feed?.version} loaded, ${health.stops} stops`);
  check((health.feed?.days_left ?? -1) >= 14, `the timetable has ${health.feed?.days_left} days left (at least 14)`);

  const found = await call("find_station", { query: "piata unirii", limit: 3 });
  check(found.places?.[0]?.kind === "metro", `find_station: ${found.places?.map((p: { id: string; name: string }) => `${p.name} (${p.id})`).join(", ")}`);

  const r = await call("route", { from: "Pipera", to: "Tudor Arghezi", depart_at: "10:00", limit: 1 });
  const j = r.journeys?.[0];
  check(j?.legs?.[0]?.line === "M2" && j?.fare?.total !== undefined, `route Pipera to Tudor Arghezi: ${j?.departs} to ${j?.arrives}, ${j?.fare?.total} ${j?.fare?.currency}`);

  const st = await call("station", { station: "Piata Victoriei" });
  check((st.entrances?.length ?? 0) > 0 && st.lines?.includes("M1") && st.lines?.includes("M2"), `station Piața Victoriei: ${st.lines?.slice(0, 4).join(", ")}, ${st.entrances?.length} entrances`);

  const l = await call("line", { line: "M2" });
  check((l.directions?.[0]?.stops?.length ?? 0) > 10, `line M2: ${l.directions?.map((d: { towards: string; stops: unknown[] }) => `${d.towards} ${d.stops.length} stops`).join("; ")}`);

  const d = await call("departures", { station: "Universitate", time: "12:00", limit: 3 });
  check((d.departures?.length ?? 0) > 0, `departures Universitate: ${d.departures?.map((x: { time: string; line: string; towards: string }) => `${x.time.slice(11)} ${x.line} ${x.towards}`).join(", ")}`);
  // Now, with the live trip updates: every time says which kind it is; the count of predicted ones depends on the hour.
  const now = await call("departures", { station: "Universitate", limit: 10 });
  check(
    (now.departures ?? []).every((x: { time_is?: string }) => x.time_is === "predicted" || x.time_is === "scheduled") && typeof now.live?.source === "string",
    `departures Universitate now: ${now.live?.predicted ?? 0} predicted, ${now.live?.scheduled_only ?? 0} scheduled only; ${now.live?.note ?? now.live?.source}`,
  );

  const a = await call("alerts", { limit: 2 });
  check(a.error === undefined && typeof a.published === "number", `alerts: ${a.published} published, ${a.matching} in effect`);

  const nowhere = await call("route", { from: "Zzyzx Qwv", to: "Pipera" });
  check(nowhere.error?.kind === "input", "a place that matches nothing is refused");

  await client.close();
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  console.log("\nsmoke: every check passed");
};

main().catch((error: unknown) => {
  console.error("smoke failed:", error);
  process.exit(1);
});

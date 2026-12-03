/**
 * Live smoke test: drives the server as a real MCP client would, against
 * data.gov.ro and Infofer's live map. Reads only.
 *
 *   npm run build -w @foreverworks/mcp-romania-trains
 *   npx tsx scripts/smoke.ts
 *   MCP_URL=http://127.0.0.1:<port>/mcp MCP_TOKEN_FILE=<token file> npx tsx scripts/smoke.ts
 *
 * health and operators (at least two operators loaded); journeys between
 * București Nord and Brașov a week from today, which must find trains of more
 * than one operator; a station board; one train's stops; the live map (an
 * empty map in the small hours is not a failure); and a station that matches
 * nothing, which must be refused.
 */
import { connectSmoke, toolJson } from "@foreverworks/mcp-kit";

const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`  ${ok ? "ok" : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

/** A week from today in Bucharest: always inside the timetable in force or the next one. */
const inAWeek = (): string => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date(Date.now() + 7 * 86_400_000));

const main = async (): Promise<void> => {
  const client = await connectSmoke({ name: "smoke" });
  const call = async (name: string, args: Record<string, unknown> = {}) => toolJson(await client.callTool({ name, arguments: args }));

  const { tools } = await client.listTools();
  console.log("tools:", tools.map((t) => t.name).join(", "));
  const health = await call("health");
  console.log("health:", JSON.stringify(health));
  check(health.ok === true && health.trains > 1000, `timetables load: ${health.trains} trains, ${health.stations} stations`);

  const ops = await call("operators");
  const names: string[] = ops.operators?.map((o: { name: string }) => o.name) ?? [];
  console.log("operators:", names.join("; "), "| skipped:", (ops.skipped ?? []).map((s: { name: string }) => s.name).join("; "));
  check(names.length >= 2, `${names.length} operators loaded`);

  const date = inAWeek();
  const j = await call("journeys", { from: "Bucuresti Nord", to: "Brasov", date, after: "00:00", limit: 20 });
  const legs: { train: string; operator: string; departs: string }[] = (j.journeys ?? []).flatMap((x: { legs: unknown[] }) => x.legs);
  const byOperator = [...new Set(legs.map((l) => l.operator))];
  console.log(`journeys București Nord to Brașov on ${date}: ${j.journeys?.length ?? 0}, operators: ${byOperator.join("; ")}`);
  for (const x of (j.journeys ?? []).slice(0, 5)) console.log("   ", x.departs, "->", x.arrives, x.changes, "changes,", x.legs.map((l: { category: string; train: string; operator: string }) => `${l.category} ${l.train} (${l.operator})`).join(" + "));
  check((j.journeys?.length ?? 0) > 0, "journeys found");
  check(byOperator.length > 1, "trains of more than one operator between București Nord and Brașov");

  const board = await call("station_board", { station: "Brasov", date, from_time: "17:00", limit: 5 });
  check((board.trains?.length ?? 0) > 0, `Brașov departures after 17:00: ${board.trains?.map((t: { time: string; number: string; to: string }) => `${t.time.slice(11)} ${t.number} to ${t.to}`).join(", ")}`);

  const first = legs[0];
  if (first !== undefined) {
    const t = await call("train", { number: first.train, date });
    check(t.trains?.[0]?.runs_on_date === true, `train ${first.train} runs on ${date}, ${t.trains?.[0]?.stops?.length} stops`);
  }

  const live = await call("live_trains", { limit: 3 });
  check(live.ok === true, `live map read: ${live.running_now} trains running now${live.trains?.[0] ? `, most delayed ${live.trains[0].number} at ${live.trains[0].delay_minutes} min` : ""}`);

  const nowhere = await call("journeys", { from: "Zzyzx", to: "Brasov", date });
  check(nowhere.error?.kind === "input", "a station that matches nothing is refused");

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

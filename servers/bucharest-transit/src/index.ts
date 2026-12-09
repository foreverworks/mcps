#!/usr/bin/env node
import { packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import { buildDeps } from "./composition.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

const INSTRUCTIONS =
  "Bucharest's public transport, metro (Metrorex) and surface lines (STB buses, trams and trolleybuses, plus the Ilfov operators), from the " +
  "transport authority's official GTFS timetable kept on disk. Start with route for a trip between two places: it plans with real departures, " +
  "transfers, walking and the fare. station tells exits, lines and first and last trains; departures the next ones from a stop; line a line's " +
  "stops and frequency; alerts the live disruptions. Names may be typed without diacritics. Times are Bucharest's. departures and the first " +
  "ride of a route show the live predicted time where the authority's feed has one and say which times are only the timetable's: check " +
  "alerts before promising a connection.";

/**
 * MCP server for Bucharest's public transport. stdio by default, HTTP when
 * MCP_HTTP_PORT is set. Nothing is written to stdout: over stdio it IS the
 * protocol channel.
 */
const main = async (): Promise<void> => {
  const deps = buildDeps();
  await serve({ name: "bucharest-transit", version: packageVersion(import.meta.url), ...packageIdentity(import.meta.url), instructions: INSTRUCTIONS, policy: POLICY, register: (server) => registerAll(server, deps) });
};

main().catch((error: unknown) => {
  console.error("bucharest-transit failed to start:", error);
  process.exit(1);
});

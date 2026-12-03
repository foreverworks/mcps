#!/usr/bin/env node
import { packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import { buildDeps } from "./composition.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

const INSTRUCTIONS =
  "Romania's passenger train timetables for every operator Infofer publishes on data.gov.ro (CFR Călători, Regio Călători, Transferoviar, " +
  "Interregional, Astra Trans Carpatic, Softrans and others), plus live delays from Infofer's public map. Start with journeys for a trip " +
  "between two places, station_board for a station's trains, train for one train's stops. Station names may be typed without diacritics; " +
  "find_station resolves a vague one. Dates and times are Bucharest's. Timetables are static: no platforms or cancellations; live_trains " +
  "gives delay and estimated position of trains running now.";

/**
 * MCP server for Romania's passenger train timetables. stdio by default, HTTP
 * when MCP_HTTP_PORT is set. Nothing is written to stdout: over stdio it IS
 * the protocol channel.
 */
const main = async (): Promise<void> => {
  const deps = buildDeps();
  await serve({ name: "romania-trains", version: packageVersion(import.meta.url), ...packageIdentity(import.meta.url), instructions: INSTRUCTIONS, policy: POLICY, register: (server) => registerAll(server, deps) });
};

main().catch((error: unknown) => {
  console.error("romania-trains failed to start:", error);
  process.exit(1);
});

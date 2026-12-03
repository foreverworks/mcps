#!/usr/bin/env node
import { packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import { buildDeps } from "./composition.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

const INSTRUCTIONS =
  "Airbnb stays, read-only, from airbnb.com's public pages: search by place, dates, guests and price, then listing for one stay in full (house " +
  "rules, amenities, host, location). Nothing here books or messages. Start with search; pass its ids to listing. Prices are exact text in the " +
  "currency asked. Search runs only if the operator opted out of robots.txt; health says whether it is enabled.";

/**
 * MCP server for Airbnb stays. stdio by default, HTTP when MCP_HTTP_PORT is
 * set. Nothing is written to stdout: over stdio it IS the protocol channel.
 */
const main = async (): Promise<void> => {
  const version = packageVersion(import.meta.url);
  const deps = buildDeps(process.env, { version });
  await serve({ name: "airbnb", version, ...packageIdentity(import.meta.url), instructions: INSTRUCTIONS, policy: POLICY, register: (server) => registerAll(server, deps) });
};

main().catch((error: unknown) => {
  console.error("airbnb failed to start:", error);
  process.exit(1);
});

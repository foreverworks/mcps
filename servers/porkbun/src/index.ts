#!/usr/bin/env node
import { needsPerson, packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import { buildDeps } from "./composition.js";
import { CONFIRM_WRITES_VARIABLE, FREE_RECORD_TYPES_VARIABLE, policyFromEnv } from "./mcp/confirmWrites.js";
import { instructionsFor } from "./mcp/instructions.js";
import { registerAll } from "./mcp/register.js";
import { loadToolsets } from "./mcp/toolsets.js";

/**
 * Porkbun's official MCP tools (`@porkbunllc/mcp-server`, pinned), served by
 * mcp-kit: stdio by default, HTTP when MCP_HTTP_PORT is set, with the kit's
 * token auth, audit line, limits, and every `money` tool marked for the
 * client to confirm with its user. Nothing is written to stdout: over stdio it
 * IS the protocol channel.
 *
 * PORKBUN_TOOLSETS picks the toolsets it serves (every one by default); the
 * policy, and so the tools registered, and the instructions follow from it.
 * PORKBUN_CONFIRM_WRITES (off by default) confirms the other changes, DNS and
 * the rest, as purchases are (`routing`: only those that decide where a domain,
 * its web and its mail go), and PORKBUN_FREE_RECORD_TYPES lets records of the
 * types it lists through unasked; money is confirmed either way.
 */
const main = async (): Promise<void> => {
  const deps = buildDeps();
  const full = policyFromEnv(deps.porkbun, process.env);
  const { loaded, policy } = loadToolsets(full.policy);
  if (full.confirmWrites !== false) {
    const confirmed = Object.values(policy).filter((rule) => rule.access === "write" && needsPerson(rule)).length;
    const which = full.confirmWrites === "routing" ? "routing writes (nameservers, DNSSEC and glue records, forwards, DNS and Cloudflare records)" : "write tools (DNS, nameservers, forwards, hosting and the rest)";
    const free = full.freeRecordTypes.length === 0 ? "" : `; records of type ${full.freeRecordTypes.join(", ")} run unconfirmed (${FREE_RECORD_TYPES_VARIABLE})`;
    console.error(`porkbun: ${CONFIRM_WRITES_VARIABLE} is ${full.confirmWrites === "routing" ? "routing" : "on"}: ${String(confirmed)} ${which} are confirmed like purchases; MCP_CONFIRM says how${free}`);
  }
  await serve({ name: "porkbun", version: packageVersion(import.meta.url), ...packageIdentity(import.meta.url), instructions: instructionsFor(loaded), policy, register: (server) => registerAll(server, deps, policy) });
};

main().catch((error: unknown) => {
  console.error("porkbun failed to start:", error);
  process.exit(1);
});

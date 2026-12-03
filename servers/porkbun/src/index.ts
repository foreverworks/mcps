#!/usr/bin/env node
import { needsPerson, packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import { buildDeps } from "./composition.js";
import { CONFIRM_WRITES_VARIABLE, policyFromEnv } from "./mcp/confirmWrites.js";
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
 * the rest, as purchases are; money is confirmed either way.
 */
const main = async (): Promise<void> => {
  const deps = buildDeps();
  const full = policyFromEnv(deps.porkbun.catalog, process.env);
  const { loaded, policy } = loadToolsets(full.policy);
  if (full.confirmWrites) {
    const confirmed = Object.values(policy).filter((rule) => rule.access === "write" && needsPerson(rule)).length;
    console.error(`porkbun: ${CONFIRM_WRITES_VARIABLE} is on: ${String(confirmed)} write tools (DNS, nameservers, forwards, hosting and the rest) are confirmed like purchases; MCP_CONFIRM says how`);
  }
  await serve({ name: "porkbun", version: packageVersion(import.meta.url), ...packageIdentity(import.meta.url), instructions: instructionsFor(loaded), policy, register: (server) => registerAll(server, deps, policy) });
};

main().catch((error: unknown) => {
  console.error("porkbun failed to start:", error);
  process.exit(1);
});

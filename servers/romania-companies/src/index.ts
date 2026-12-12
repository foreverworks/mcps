#!/usr/bin/env node
import { packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import { buildDeps } from "./composition.js";
import { INSTRUCTIONS } from "./mcp/instructions.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

/**
 * MCP server for Romanian company data. stdio by default, HTTP when
 * MCP_HTTP_PORT is set. Nothing is written to stdout: over stdio it IS the
 * protocol channel.
 */
const main = async (): Promise<void> => {
  const { deps, registry } = buildDeps();
  await serve({
    name: "romania-companies",
    version: packageVersion(import.meta.url),
    ...packageIdentity(import.meta.url),
    instructions: INSTRUCTIONS,
    policy: POLICY,
    register: (server) => registerAll(server, deps, registry),
  });
};

main().catch((error: unknown) => {
  console.error("romania-companies failed to start:", error);
  process.exit(1);
});

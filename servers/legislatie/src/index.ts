#!/usr/bin/env node
import { packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import { buildApp } from "./composition.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

const INSTRUCTIONS =
  "Romanian legislation from the Ministry of Justice's Portal Legislativ (legislatie.just.ro): the consolidated text in force of the codes and any act, article by article," +
  " and the consolidation that was in force on an earlier day (as_of). Start with `codes` for a code by name or `search_acts` for any other act, then `act_outline` to see its" +
  " divisions and article numbers, `read_articles` for the text and `search_in_act` to find the articles on a subject. The consolidated text is the portal's working text," +
  " not the authentic one, which is only what Monitorul Oficial published: say so when quoting it as law.";

/**
 * MCP server for Romanian legislation. stdio by default, HTTP when
 * MCP_HTTP_PORT is set. Nothing is written to stdout: over stdio it IS the
 * protocol channel.
 */
const main = async (): Promise<void> => {
  const { deps, documents } = buildApp();
  await serve({
    name: "legislatie",
    version: packageVersion(import.meta.url),
    ...packageIdentity(import.meta.url),
    instructions: INSTRUCTIONS,
    policy: POLICY,
    register: (server) => registerAll(server, deps, documents),
  });
};

main().catch((error: unknown) => {
  console.error("legislatie failed to start:", error);
  process.exit(1);
});

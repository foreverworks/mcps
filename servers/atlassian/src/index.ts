#!/usr/bin/env node
import { packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import type { Access } from "./domain/access.js";
import { buildDeps } from "./composition.js";
import { policyFor } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

const instructionsFor = (access: Access): string =>
  "Jira and Confluence of one Atlassian account, through Atlassian's own MCP server. " +
  (access === "write"
    ? "This server may create and change issues, pages and comments, and what it writes appears under the signed-in person's name; ask before each write. Nothing here deletes. "
    : "It is read-only: nothing here changes Jira or Confluence. ") +
  "Start with health. When it says there is no grant, or a call answers not_authorized, the account's owner signs in: begin_authorization, they open its link in a browser, sign in to Atlassian and pick the site, " +
  "then complete_authorization with the address the browser lands on. Then call getAccessibleAtlassianResources for the site's cloudId, which most tools take. " +
  "getConfluenceContent returns only a summary unless its detail argument asks for more: read that argument's allowed values in its input schema before you quote a page. " +
  "An organisation's admin can block this client, and some calls (search, executeRead) can use the site's Rovo credits.";

/**
 * MCP server bridging Atlassian's hosted MCP server. stdio by default, HTTP when
 * MCP_HTTP_PORT is set. Nothing is written to stdout: over stdio it IS the
 * protocol channel.
 */
const main = async (): Promise<void> => {
  const deps = await buildDeps(process.env);
  await serve({
    name: "atlassian",
    version: packageVersion(import.meta.url),
    ...packageIdentity(import.meta.url),
    instructions: instructionsFor(deps.config.access),
    policy: policyFor(deps.config.access),
    register: (server) => registerAll(server, deps),
  });
};

main().catch((error: unknown) => {
  console.error("atlassian failed to start:", error);
  process.exit(1);
});

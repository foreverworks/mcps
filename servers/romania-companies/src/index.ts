#!/usr/bin/env node
import { packageIdentity, packageVersion, serve } from "@foreverworks/mcp-kit";

import { buildDeps } from "./composition.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

const INSTRUCTIONS =
  "Romanian companies from free official data: ONRC's trade register (identity, status, CAEN activities, administrators and other " +
  "representatives), the Ministry of Finance's financial statements since 2008, and ANAF's live VAT registry and balance sheets. " +
  "Start with company for a fiscal code (CUI) or register number, search_companies by name, activity or place, find_person for the " +
  "companies a person runs, financials for a company's years with year-over-year change. Money is whole lei as exact text. Reads only. " +
  "No source has shareholders, beneficial owners or court cases.";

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

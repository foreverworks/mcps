/**
 * bnr as a Cloudflare Worker: the public server (no sign-in, read tools only)
 * that index.ts serves on Node with MCP_HTTP_PUBLIC_HOSTS, with the same
 * name, instructions, policy and tools. scripts/workers.ts bundles it into
 * one ES module; docs/configuration.md says how to deploy and configure it.
 *
 * A Worker has no files to read, so the version, title, home page and icon
 * come into the bundle when it is built: the package.json as JSON, the icon
 * as bytes (a Data rule).
 */
import { identityOf, serveWorker, versionOf } from "@foreverworks/mcp-kit/worker";

import icon from "../icons/icon-48.png";
import pkg from "../package.json" with { type: "json" };
import { buildDeps } from "./composition.js";
import { INSTRUCTIONS } from "./mcp/instructions.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

const deps = buildDeps();

export default serveWorker({
  name: "bnr",
  version: versionOf(pkg, "of bnr"),
  ...identityOf(pkg, icon, "of bnr"),
  instructions: INSTRUCTIONS,
  policy: POLICY,
  register: (server) => registerAll(server, deps),
});

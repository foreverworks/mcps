/**
 * anaf-efactura as a Cloudflare Worker: the public server (no sign-in, no
 * company's grant) that index.ts serves on Node with MCP_HTTP_PUBLIC_HOSTS and
 * ANAF_EFACTURA_TOOLSETS=registry,documents, with the same name, instructions,
 * policy and tools. A Worker started with any other toolset does not start:
 * the same refusal as on Node (mcp/toolsets.ts, publicRefusal), checked by
 * serveWorker while the module loads. The VAT registry is paced at one call a
 * second (infra/anafApi.ts); with the MCP_PACER binding that holds across every
 * isolate of the Worker, through the kit's UpstreamPacer, which this module
 * exports for the binding's class. scripts/workers.ts bundles it into one
 * ES module; docs/configuration.md says how to deploy and configure it.
 *
 * A Worker has no files to read, so the version, title, home page and icon
 * come into the bundle when it is built: the package.json as JSON, the icon
 * as bytes (a Data rule).
 */
import { identityOf, serveWorker, versionOf } from "@foreverworks/mcp-kit/worker";

import icon from "../icons/icon-48.png";
import pkg from "../package.json" with { type: "json" };
import { buildDeps } from "./composition.js";
import { instructionsFor } from "./mcp/instructions.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";
import { loadToolsets, publicRefusal } from "./mcp/toolsets.js";

export { UpstreamPacer } from "@foreverworks/mcp-kit/worker";

const { loaded, policy, mode } = loadToolsets(POLICY);
const deps = buildDeps(process.env, { mode });

export default serveWorker({
  name: "anaf-efactura",
  version: versionOf(pkg, "of anaf-efactura"),
  ...identityOf(pkg, icon, "of anaf-efactura"),
  instructions: instructionsFor(loaded, mode),
  policy,
  publicRefusal: publicRefusal(mode),
  register: (server) => registerAll(server, deps, loaded),
});

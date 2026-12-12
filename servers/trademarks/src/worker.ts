/**
 * trademarks as a Cloudflare Worker: the public server (no sign-in, read
 * tools only) that index.ts serves on Node with MCP_HTTP_PUBLIC_HOSTS and
 * TRADEMARKS_TOOLSETS=search, with the same name, instructions, policy and
 * tools: health, search_marks and get_mark, on USPTO's search (workerEnv.ts).
 * scripts/workers.ts bundles it into one ES module; docs/configuration.md
 * says how to deploy and configure it.
 *
 * USPTO's search is paced at one call a second (infra/http.ts). With the
 * MCP_PACER binding that holds across every isolate of the Worker, through
 * the kit's UpstreamPacer, which this module exports for the binding's class.
 *
 * A Worker has no files to read, so the version, title, home page and icon
 * come into the bundle when it is built, and nothing works out where the
 * outbox folder of download_mark_documents (not served here) would be.
 */
import { identityOf, serveWorker, versionOf } from "@foreverworks/mcp-kit/worker";

import icon from "../icons/icon-48.png";
import pkg from "../package.json" with { type: "json" };
import type { OutboxPort } from "./app/ports.js";
import { buildDeps } from "./composition.js";
import { instructionsFor } from "./mcp/instructions.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";
import { loadToolsets, publicRefusal } from "./mcp/toolsets.js";
import { workerEnvOf } from "./workerEnv.js";

export { UpstreamPacer } from "@foreverworks/mcp-kit/worker";

const NO_OUTBOX: OutboxPort = { save: () => Promise.reject(new Error("a Worker has no outbox: download_mark_documents is served on Node only")) };

const env = workerEnvOf(process.env);
const { loaded, policy } = loadToolsets(POLICY, env);
const deps = buildDeps(env, {}, NO_OUTBOX);

export default serveWorker({
  name: "trademarks",
  version: versionOf(pkg, "of trademarks"),
  ...identityOf(pkg, icon, "of trademarks"),
  instructions: instructionsFor(loaded),
  policy,
  publicRefusal: publicRefusal(loaded),
  env,
  register: (server) => registerAll(server, deps, policy),
});

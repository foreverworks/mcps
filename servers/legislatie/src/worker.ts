/**
 * legislatie as a Cloudflare Worker: the public server (no sign-in, read tools only) at a hosted address, with the
 * tool names of the server index.ts runs on Node. scripts/workers.ts bundles it into one ES module;
 * docs/configuration.md says how to deploy and configure it.
 *
 * It does not read the Portal Legislativ: it answers from a copy of the acts in the public dataset
 * foreverworks/surse-oficiale-ro. A scheduled job packs the dataset with scripts/build-data.ts and stores the pack in
 * the R2 bucket bound as MCP_DATA; this Worker follows the pointer to it and reads the parts an answer needs
 * (docs/configuration.md, A public server on Cloudflare Workers). So its tools have descriptions and answers of their
 * own (mcp/registerHeld.ts, test/tools.worker.snapshot.json): what they hold, and when it was last compared with the
 * portal. The page parser stays out of the bundle.
 *
 * A Worker has no files to read, so the version, title, home page and icon come into the bundle when it is built: the
 * package.json as JSON, the icon as bytes (a Data rule).
 */
import { bucketOf, followPointer, identityOf, openDataPack, serveWorker, versionOf } from "@foreverworks/mcp-kit/worker";

import icon from "../icons/icon-48.png";
import pkg from "../package.json" with { type: "json" };
import { makeHeldCopy, makeHeldDocuments, openHoldings } from "./infra/heldDocuments.js";
import { PACK_FORMAT } from "./infra/pack.js";
import { POLICY } from "./mcp/policy.js";
import { HELD_INSTRUCTIONS, registerHeld } from "./mcp/registerHeld.js";

const follower = followPointer({ server: "legislatie", formats: [PACK_FORMAT], load: async (bucket, pointer) => openHoldings(await openDataPack(bucket, pointer)) });

const deps = { follower, now: Date.now };
const copy = makeHeldCopy(deps);
const documents = makeHeldDocuments(deps);

export default serveWorker({
  name: "legislatie",
  version: versionOf(pkg, "of legislatie"),
  ...identityOf(pkg, icon, "of legislatie"),
  instructions: HELD_INSTRUCTIONS,
  policy: POLICY,
  register: (server) => registerHeld(server, copy, documents),
  bind: (env, ctx) => follower.bind(bucketOf(env), ctx),
});

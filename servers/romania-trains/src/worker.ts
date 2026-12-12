/**
 * romania-trains as a Cloudflare Worker: the public server (no sign-in, read
 * tools only) that index.ts serves on Node, with the same name, instructions,
 * policy and tools. scripts/workers.ts bundles it into one ES module;
 * docs/configuration.md says how to deploy and configure it.
 *
 * The timetables are not read from data.gov.ro here: a scheduled job builds
 * them into one snapshot with scripts/build-data.ts and stores it in the R2
 * bucket bound as MCP_DATA, and this Worker follows the pointer to it
 * (docs/configuration.md, A public server on Cloudflare Workers). The XML
 * reader stays out of the bundle. The live map is read from Infofer as on
 * Node, so a deployment that sets MCP_EGRESS_ALLOW lists its host,
 * mersultrenurilor.infofer.ro.
 *
 * A Worker has no files to read, so the version, title, home page and icon
 * come into the bundle when it is built: the package.json as JSON, the icon
 * as bytes (a Data rule).
 */
import { bucketOf, followPointer, gunzipInto, identityOf, serveWorker, versionOf } from "@foreverworks/mcp-kit/worker";

import icon from "../icons/icon-48.png";
import pkg from "../package.json" with { type: "json" };
import type { Deps } from "./app/ports.js";
import { makeLiveMap } from "./infra/liveMap.js";
import { decodeSnapshot, freshOf, makeSnapshotTimetables, SNAPSHOT_FORMAT } from "./infra/snapshot.js";
import { INSTRUCTIONS } from "./mcp/instructions.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";
import { TIME_ZONE } from "./zone.js";

const follower = followPointer({
  server: "romania-trains",
  formats: [SNAPSHOT_FORMAT],
  load: async (bucket, pointer) => {
    if (pointer.key === undefined) throw new Error("the pointer names no object");
    const object = await bucket.get(pointer.key);
    if (object === null) throw new Error(`${pointer.key} is not in the bucket`);
    return freshOf(decodeSnapshot(await gunzipInto(object.body, pointer.bytes)));
  },
});

const deps: Deps = { timetables: makeSnapshotTimetables(() => follower.current()), live: makeLiveMap(Date.now), now: Date.now, timeZone: TIME_ZONE };

export default serveWorker({
  name: "romania-trains",
  version: versionOf(pkg, "of romania-trains"),
  ...identityOf(pkg, icon, "of romania-trains"),
  instructions: INSTRUCTIONS,
  policy: POLICY,
  register: (server) => registerAll(server, deps),
  bind: (env, ctx) => follower.bind(bucketOf(env), ctx),
});

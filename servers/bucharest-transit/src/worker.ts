/**
 * bucharest-transit as a Cloudflare Worker: the same server as index.ts, with
 * the same name, instructions, policy and tools, answering from the index a
 * scheduled job built outside the Worker (scripts/build-data.ts) and put in
 * the data bucket. The Worker never reads or parses the GTFS zip, which takes
 * about 340 MB: it loads the snapshot (infra/snapshot.ts) into one buffer and
 * follows the pointer to it. Alerts and trip updates are read live from the
 * transport authority, as on Node.
 *
 * This file and what it imports must not reach the zip, the CSV reader or the
 * feed source (they read files and parse the whole feed): composition.ts is
 * the Node composition root, this is the Worker's.
 */
import { bucketOf, followPointer, gunzipInto, identityOf, serveWorker, versionOf } from "@foreverworks/mcp-kit/worker";

import type { Deps } from "./app/ports.js";
import icon from "../icons/icon-48.png";
import pkg from "../package.json" with { type: "json" };
import { TIME_ZONE, USER_AGENT } from "./constants.js";
import { makeAlerts } from "./infra/alerts.js";
import { decodeIndex, SNAPSHOT_FORMAT } from "./infra/snapshot.js";
import { makeSnapshotFeed } from "./infra/snapshotFeed.js";
import { makeTripUpdates } from "./infra/tripUpdates.js";
import { INSTRUCTIONS } from "./mcp/instructions.js";
import { POLICY } from "./mcp/policy.js";
import { registerAll } from "./mcp/register.js";

const SERVER = "bucharest-transit";

const follower = followPointer({
  server: SERVER,
  formats: [SNAPSHOT_FORMAT],
  load: async (bucket, pointer) => {
    if (pointer.key === undefined) throw new Error("the pointer names no object");
    const object = await bucket.get(pointer.key);
    if (object === null) throw new Error(`${pointer.key} is not in the bucket`);
    return decodeIndex(await gunzipInto(object.body, pointer.bytes));
  },
});

const now = Date.now;
const deps: Deps = {
  feed: makeSnapshotFeed(follower.current, follower.peek),
  alerts: makeAlerts(now, { userAgent: USER_AGENT }),
  tripUpdates: makeTripUpdates(now, { userAgent: USER_AGENT }),
  now,
  timeZone: TIME_ZONE,
};

export default serveWorker({
  name: SERVER,
  version: versionOf(pkg, `of ${SERVER}`),
  ...identityOf(pkg, icon, `of ${SERVER}`),
  instructions: INSTRUCTIONS,
  policy: POLICY,
  bind: (env, ctx) => follower.bind(bucketOf(env), ctx),
  register: (server) => registerAll(server, deps),
});

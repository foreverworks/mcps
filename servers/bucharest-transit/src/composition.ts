import { envPath, stateDirOf } from "@foreverworks/mcp-kit";

import type { Deps } from "./app/ports.js";
import { dateIn } from "./app/usecases/common.js";
import { TIME_ZONE, USER_AGENT } from "./constants.js";
import { makeAlerts } from "./infra/alerts.js";
import { makeFeedSource } from "./infra/feedSource.js";
import { makeTripUpdates } from "./infra/tripUpdates.js";

export { TIME_ZONE, USER_AGENT };

export type BuildOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  /** Stands in for the network in tests. */
  readonly fetcher?: typeof fetch;
};

/**
 * The composition root: the only module naming both a port and what
 * implements it. Nothing here touches the disk or the network; the feed is
 * read when a tool first asks.
 */
export const buildDeps = ({ env = process.env, now = Date.now, fetcher }: BuildOptions = {}): Deps => {
  const url = env["BUCHAREST_TRANSIT_FEED_URL"]?.trim() || undefined;
  const alertsUrl = env["BUCHAREST_TRANSIT_ALERTS_URL"]?.trim() || undefined;
  const tripUpdatesUrl = env["BUCHAREST_TRANSIT_TRIP_UPDATES_URL"]?.trim() || undefined;
  const file = envPath(env, "BUCHAREST_TRANSIT_FEED_FILE");
  return {
    feed: makeFeedSource(now, {
      ...(url === undefined ? {} : { url }),
      ...(file === undefined ? {} : { file }),
      stateDir: stateDirOf(env, "bucharest-transit", "BUCHAREST_TRANSIT_STATE_DIR"),
      ...(fetcher === undefined ? {} : { fetch: fetcher }),
      userAgent: USER_AGENT,
      today: () => dateIn(TIME_ZONE, now()),
    }),
    alerts: makeAlerts(now, { ...(alertsUrl === undefined ? {} : { url: alertsUrl }), ...(fetcher === undefined ? {} : { fetch: fetcher }), userAgent: USER_AGENT }),
    tripUpdates: makeTripUpdates(now, { ...(tripUpdatesUrl === undefined ? {} : { url: tripUpdatesUrl }), ...(fetcher === undefined ? {} : { fetch: fetcher }), userAgent: USER_AGENT }),
    now,
    timeZone: TIME_ZONE,
  };
};

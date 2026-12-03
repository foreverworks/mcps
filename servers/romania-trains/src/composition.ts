import type { Deps } from "./app/ports.js";
import { dateIn } from "./app/usecases/common.js";
import { type DataGovOptions, makeDataGov } from "./infra/datagov.js";
import { type LiveMapOptions, makeLiveMap } from "./infra/liveMap.js";

/** Romania's calendar: a timetable's dates and times are Bucharest's, whatever the host's zone. */
export const TIME_ZONE = "Europe/Bucharest";

export type BuildOptions = {
  readonly now?: () => number;
  readonly dataGov?: DataGovOptions;
  readonly liveMap?: LiveMapOptions;
};

/**
 * The composition root: the only module naming both a port and what
 * implements it. Nothing here touches the network; the timetables are read
 * when a tool first asks.
 */
export const buildDeps = ({ now = Date.now, dataGov = {}, liveMap = {} }: BuildOptions = {}): Deps => ({
  timetables: makeDataGov(now, () => dateIn(TIME_ZONE, now()), dataGov),
  live: makeLiveMap(now, liveMap),
  now,
  timeZone: TIME_ZONE,
});

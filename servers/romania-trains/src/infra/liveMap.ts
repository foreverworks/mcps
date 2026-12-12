import { liveFetch, makeHttp, type HttpFailure, type HttpOptions, type HttpRequest } from "@foreverworks/mcp-kit";

import type { LivePort, LiveSnapshot, LiveTrain } from "../app/ports.js";
import { drift, fail } from "../domain/errors.js";
import { USER_AGENT } from "./userAgent.js";

/**
 * The live map on Infofer's timetable site, the one source of live train data
 * that needs no captcha (read 2026-12-03):
 *
 *   GET https://mersultrenurilor.infofer.ro/ro-RO/Trains/LoadMapPartial
 *
 * It answers HTML and JavaScript for a Leaflet map, one block per train
 * running now, every operator: the number, the category, the delay in
 * minutes, an estimated position and when it was last reported. Per block:
 *
 *   var icon=L.svgIcon({ ... bearing: 239.56, });
 *   var theoreticalGpsPositionLatitude = 45.59; var theoreticalGpsPositionLongitude = 25.64;
 *     (or lastGpsPositionLatitude / lastGpsPositionLongitude for a train that sends its own GPS fix)
 *   ... <a href="/ro-RO/Trains?TrainRunningNumber=01641&amp;Date=03.12.2026">01641</a>
 *   <span class=color-firebrick><b>3 min</b> &#xEE;nt&#xE2;rziere</span>        (or "fără întârziere", "N min mai devreme")
 *   <div class="... alert alert-success">Poziție ESTIMATĂ pe baza raportării CFR de la 23:37</div>
 *     (or "RAPORTAT de personalul CFR la HH:MM", or "Ultima poziție GPS la H:MM")
 *   searchMarkers["01641"] = marker;
 *
 * It is unversioned markup, not an API, so anything that does not parse is
 * drift. It has no platforms, no cancellations and no times per station; the
 * site's train and station pages that do are behind a captcha and are never
 * requested. The site's own map asks every 30 seconds; this server asks at
 * most once a minute, and only when a tool is called.
 */
export const INFOFER_BASE = "https://mersultrenurilor.infofer.ro";
export const MAP_PATH = "/ro-RO/Trains/LoadMapPartial";

const FRESH_MS = 60_000;

const failureFor = (failure: HttpFailure): never =>
  fail({ kind: "api", status: failure.kind === "transport" ? 0 : failure.status, message: `Infofer's live map: ${failure.message}` });

const decode = (s: string): string =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"');

const text = (html: string): string => decode(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

/** "3 min întârziere" is 3, "fără întârziere" 0, "2 min mai devreme" -2; undefined when it says something else. */
export const delayOf = (said: string): number | undefined => {
  const s = said.toLowerCase();
  if (s.includes("fără întârziere") || s.includes("fara intarziere")) return 0;
  const m = /(\d+)\s*min/.exec(s);
  if (m === null) return undefined;
  if (s.includes("devreme")) return -Number(m[1]);
  if (s.includes("întârziere") || s.includes("intarziere")) return Number(m[1]);
  return undefined;
};

/** "03.12.2026" as "2026-12-03". */
const isoOf = (dmy: string | undefined): string | undefined => {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(dmy ?? "");
  return m === null ? undefined : `${m[3]}-${m[2]}-${m[1]}`;
};

const BLOCK_END = /searchMarkers\["([^"]+)"\]\s*=\s*marker/g;

export const liveTrainsIn = (html: string): readonly LiveTrain[] => {
  const head = html.slice(0, 2000).toLowerCase();
  if (head.includes("<!doctype html") && !html.includes("searchMarkers")) fail(drift("Infofer's live map answered a whole page, not its map partial"));
  const trains: LiveTrain[] = [];
  let start = 0;
  for (const end of html.matchAll(BLOCK_END)) {
    const block = html.slice(start, end.index);
    start = (end.index ?? 0) + end[0].length;
    const number = end[1] ?? "";
    // The block's own part starts at its last icon: anything before belongs to the map's scripts.
    const own = block.slice(Math.max(0, block.lastIndexOf("L.svgIcon(")));
    // Two forms seen on 2026-12-04: theoreticalGps... (estimated) and lastGps... (the train's own fix). A block without either still has a delay.
    const lat = /(?:theoreticalGps|lastGps)PositionLatitude\s*=\s*(-?\d+(?:\.\d+)?)/.exec(own)?.[1];
    const lon = /(?:theoreticalGps|lastGps)PositionLongitude\s*=\s*(-?\d+(?:\.\d+)?)/.exec(own)?.[1];
    const bearing = /bearing:\s*(-?\d+(?:\.\d+)?)/.exec(own)?.[1];
    const category = /span-train-category-[\w-]+">([^<]*)</.exec(own)?.[1]?.trim();
    const delayHtml = /<span class=["']?color-[\w-]+["']?>([\s\S]*?)<\/span>/.exec(own)?.[1];
    const said = delayHtml === undefined ? undefined : text(delayHtml);
    const alert = /alert alert-(\w+)[^>]*>([\s\S]*?)<\/div>/.exec(own);
    const report = alert === null ? undefined : text(alert[2] ?? "");
    const date = isoOf(/TrainRunningNumber=[^&"]*&(?:amp;)?Date=([\d.]+)/.exec(own)?.[1]);
    trains.push({
      number,
      category: category === undefined || category === "" ? undefined : category,
      delayMinutes: said === undefined ? undefined : delayOf(said),
      said,
      position: lat === undefined || lon === undefined ? undefined : { latitude: Number(lat), longitude: Number(lon) },
      bearing: bearing === undefined ? undefined : Number(bearing),
      report,
      reportKind: report === undefined ? undefined : /\bgps\b/i.test(report) ? "gps" : /raportat/i.test(report) ? "reported" : "estimated",
      reportedAt: /(\d{1,2}:\d{2})\s*$/.exec(report ?? "")?.[1],
      date,
    });
  }
  if (trains.length === 0 && !/L\.map|leaflet|markers/i.test(html)) fail(drift("Infofer's live map holds no train blocks and no map script"));
  return trains;
};

export type LiveMapOptions = HttpOptions & { readonly fetch?: typeof fetch; readonly base?: string };

export const makeLiveMap = (now: () => number, { fetch: injected, base = INFOFER_BASE, ...options }: LiveMapOptions = {}): LivePort => {
  const http: HttpRequest = makeHttp({
    service: "Infofer's live map",
    isRetryable: (status) => status >= 500,
    fail: failureFor,
    attempts: 2,
    timeoutMs: 60_000,
    headers: { "user-agent": USER_AGENT, accept: "text/html", "x-requested-with": "XMLHttpRequest", referer: `${base}/ro-RO/TrainsMap` },
    fetch: injected ?? liveFetch,
    ...options,
  });
  const kept: { at: number; snapshot: Promise<LiveSnapshot> | undefined } = { at: 0, snapshot: undefined };
  return {
    snapshot: () => {
      if (kept.snapshot !== undefined && now() - kept.at < FRESH_MS) return kept.snapshot;
      const at = now();
      const snapshot = http<string>(`${base}${MAP_PATH}`, { as: "text" }).then((html): LiveSnapshot => ({ fetchedAt: at, trains: liveTrainsIn(html) }));
      kept.at = at;
      kept.snapshot = snapshot;
      snapshot.catch(() => {
        if (kept.snapshot === snapshot) kept.snapshot = undefined;
      });
      return snapshot;
    },
  };
};

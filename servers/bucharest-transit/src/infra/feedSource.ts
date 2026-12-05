import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { liveFetch, writeFileAtomic } from "@foreverworks/mcp-kit";

import type { FeedPort, FeedSource, Loaded } from "../app/ports.js";
import { apiError, asAppError, fail } from "../domain/errors.js";
import type { Feed } from "../domain/feed.js";
import { networkOf } from "../domain/network.js";
import { placesOf } from "../domain/places.js";
import { feedOf } from "./gtfs.js";
import { openZip } from "./zip.js";

/**
 * The static feed, kept on disk and compared with the published one about
 * once a week (a conditional GET on its ETag: an unchanged feed costs one
 * 304). No tool call reaches the publisher: a call answers from memory, and
 * only the first call after a start, or the first after a week, reads the
 * disk or checks for a new feed.
 *
 * Measured 2026-12-05 on TPBI's feed 6.41.1 (8.6 MB packed, 1,453,315 stop
 * times, 66,358 trips): reading it takes 2.4 s and 45 MB of heap; indexing
 * it for journeys (patterns, footpaths, places) about 3 s more. A snapshot
 * committed to the repository would have to be released again every quarter
 * (the feed's calendar runs about three months) or the published server
 * would stop answering, so the server keeps its own copy instead.
 */

export const FEED_URL = "https://gtfs.tpbi.ro/regional/BUCHAREST-REGION.zip";
const WEEK_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;
const RETRY_MS = 15 * 60_000;
/** Within this many days of the calendar's end, look for the next feed every day. */
const EXPIRY_WATCH_DAYS = 14;

export type FeedSourceOptions = {
  readonly url?: string;
  /** A feed file to read instead of downloading one; it is never refreshed. */
  readonly file?: string;
  /** Where the downloaded copy is kept. */
  readonly stateDir: string;
  readonly fetch?: typeof fetch;
  readonly userAgent?: string;
  /** The day it is, YYYY-MM-DD in Bucharest, for the expiry watch. */
  readonly today: () => string;
};

type Meta = { readonly url: string; readonly etag?: string | undefined; readonly lastModified?: string | undefined; readonly fetchedAt: number; readonly checkedAt: number };

const index = (feed: Feed, source: FeedSource): Loaded => {
  const network = networkOf(feed);
  return { feed, network, places: placesOf(network), source };
};

export const makeFeedSource = (now: () => number, options: FeedSourceOptions): FeedPort => {
  const url = options.url ?? FEED_URL;
  const fetcher = options.fetch ?? liveFetch;
  const zipPath = join(options.stateDir, "feed.zip");
  const metaPath = join(options.stateDir, "feed.json");
  let settled: Loaded | undefined;
  let inflight: Promise<Loaded> | undefined;
  let nextCheck = 0;

  const readMeta = async (): Promise<Meta | undefined> => {
    try {
      return JSON.parse(await readFile(metaPath, "utf8")) as Meta;
    } catch {
      return undefined;
    }
  };
  const writeMeta = async (meta: Meta): Promise<void> => {
    await writeFileAtomic(options.stateDir, "feed.json", `${JSON.stringify(meta, null, 2)}\n`);
  };
  const fromDisk = async (meta: Meta): Promise<Loaded> => {
    const bytes = await readFile(zipPath);
    return index(feedOf(openZip(bytes)), { url, origin: "download", etag: meta.etag, lastModified: meta.lastModified, fetchedAt: meta.fetchedAt, checkedAt: meta.checkedAt, bytes: bytes.length });
  };
  const period = (loaded: Loaded): number => {
    const end = loaded.feed.info.end;
    const daysLeft = end === "" ? 0 : Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${options.today()}T00:00:00Z`)) / DAY_MS);
    return daysLeft <= EXPIRY_WATCH_DAYS ? DAY_MS : WEEK_MS;
  };

  const refresh = async (): Promise<Loaded> => {
    if (options.file !== undefined) {
      const bytes = await readFile(options.file);
      const at = (await stat(options.file)).mtimeMs;
      return index(feedOf(openZip(bytes)), { url: "", origin: "file", etag: undefined, lastModified: undefined, fetchedAt: at, checkedAt: now(), bytes: bytes.length });
    }
    const meta = await readMeta();
    const onDisk = meta !== undefined && meta.url === url ? meta : undefined;
    // A copy checked recently is used as it is, without asking the publisher.
    if (settled === undefined && onDisk !== undefined && now() - onDisk.checkedAt < WEEK_MS) {
      const loaded = await fromDisk(onDisk).catch(() => undefined);
      if (loaded !== undefined && now() - onDisk.checkedAt < period(loaded)) return loaded;
    }
    try {
      const headers: Record<string, string> = {};
      if (options.userAgent) headers["user-agent"] = options.userAgent;
      if (onDisk?.etag) headers["if-none-match"] = onDisk.etag;
      if (onDisk?.lastModified) headers["if-modified-since"] = onDisk.lastModified;
      const response = await fetcher(url, { headers, signal: AbortSignal.timeout(120_000) }).catch((thrown: unknown) =>
        fail(apiError(0, `the feed could not be downloaded: ${thrown instanceof Error ? thrown.message : String(thrown)}`)),
      );
      if (response.status === 304 && onDisk !== undefined) {
        const checked = { ...onDisk, checkedAt: now() };
        await writeMeta(checked);
        return settled === undefined ? await fromDisk(checked) : { ...settled, source: { ...settled.source, checkedAt: checked.checkedAt } };
      }
      if (!response.ok) fail(apiError(response.status, `the feed answered HTTP ${response.status}`));
      const bytes = Buffer.from(await response.arrayBuffer());
      // Read before it replaces the copy on disk: a broken download never displaces a good feed.
      const feed = feedOf(openZip(bytes));
      await mkdir(options.stateDir, { recursive: true });
      await writeFileAtomic(options.stateDir, "feed.zip", bytes);
      const fresh: Meta = { url, etag: response.headers.get("etag") ?? undefined, lastModified: response.headers.get("last-modified") ?? undefined, fetchedAt: now(), checkedAt: now() };
      await writeMeta(fresh);
      return index(feed, { url, origin: "download", etag: fresh.etag, lastModified: fresh.lastModified, fetchedAt: fresh.fetchedAt, checkedAt: fresh.checkedAt, bytes: bytes.length });
    } catch (thrown) {
      const why = asAppError(thrown)?.message ?? String(thrown);
      if (settled !== undefined) return { ...settled, stale: `the last check for a new feed failed (${why}); answering from the copy in use` };
      if (onDisk !== undefined) {
        const loaded = await fromDisk(onDisk);
        return { ...loaded, stale: `the check for a new feed failed (${why}); answering from the copy on disk` };
      }
      throw thrown;
    }
  };

  return {
    loaded: () => {
      if (settled !== undefined && now() < nextCheck) return Promise.resolve(settled);
      if (inflight !== undefined) return inflight;
      const attempt = refresh().then(
        (loaded) => {
          settled = loaded;
          nextCheck = options.file !== undefined ? Number.POSITIVE_INFINITY : loaded.stale !== undefined ? now() + RETRY_MS : loaded.source.checkedAt + period(loaded);
          inflight = undefined;
          return loaded;
        },
        (thrown: unknown) => {
          inflight = undefined;
          throw thrown;
        },
      );
      inflight = attempt;
      return attempt;
    },
    peek: () => settled,
  };
};

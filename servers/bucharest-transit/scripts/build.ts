import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { liveFetch, writeDataObject } from "@foreverworks/mcp-kit";

import { dateIn } from "../src/app/usecases/common.js";
import { asAppError } from "../src/domain/errors.js";
import { TIME_ZONE, USER_AGENT } from "../src/constants.js";
import { FEED_URL, makeFeedSource } from "../src/infra/feedSource.js";
import { encodeIndex, SNAPSHOT_FORMAT } from "../src/infra/snapshot.js";

export const SERVER = "bucharest-transit";

export type BuildOptions = {
  /** Where the snapshot and its pointer are written. */
  readonly out: string;
  /** A feed file to read instead of downloading one. */
  readonly feedFile?: string | undefined;
  /** The feed's URL (default the published one). */
  readonly url?: string | undefined;
  /** The live pointer's text: nothing is built or written when the publisher's feed is the one it was built from. */
  readonly current?: string | undefined;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
};

export type BuildResult =
  | { readonly built: false; readonly summary: string }
  | { readonly built: true; readonly summary: string; readonly objectPath: string; readonly pointerPath: string; readonly bytes: number; readonly storedBytes: number };

type CurrentSource = { readonly url?: string; readonly etag?: string | null; readonly last_modified?: string | null; readonly feed_version?: string };

/** The live pointer's source; a pointer in another format (the one before a format change) is no pointer, and the build goes ahead. */
const currentSourceOf = (text: string): CurrentSource | undefined => {
  const pointer = JSON.parse(text) as { readonly format?: string; readonly source?: CurrentSource };
  if (pointer.format !== SNAPSHOT_FORMAT) {
    console.log(`${SERVER}: the current pointer is format "${String(pointer.format)}", this builder writes "${SNAPSHOT_FORMAT}": building`);
    return undefined;
  }
  return pointer.source ?? {};
};

/**
 * Downloads the feed (a plain GET, or a conditional one when the live pointer
 * is given: a 304, or a 200 with the ETag the pointer already has, builds
 * nothing and writes nothing), indexes it with the server's own code and
 * writes the data object and its pointer.
 */
export const buildData = async (options: BuildOptions): Promise<BuildResult> => {
  const now = options.now ?? Date.now;
  const fetcher = options.fetch ?? liveFetch;
  const current = options.current === undefined ? undefined : currentSourceOf(options.current);
  const url = options.url ?? (current?.url !== undefined && current.url !== "" ? current.url : FEED_URL);
  let download: typeof fetch | undefined;

  if (current !== undefined && options.feedFile === undefined) {
    const headers: Record<string, string> = { "user-agent": USER_AGENT };
    if (current.etag) headers["if-none-match"] = current.etag;
    if (current.last_modified) headers["if-modified-since"] = current.last_modified;
    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(120_000) });
    const etag = response.headers.get("etag");
    if (response.status === 304 || (response.ok && etag !== null && etag === current.etag)) {
      await response.body?.cancel();
      return { built: false, summary: `${SERVER}: unchanged: ${url} is still feed ${current.feed_version ?? "?"} (etag ${etag ?? current.etag ?? "none"})` };
    }
    // The body already on its way is the download: the feed source reads it as its own.
    download = (async () => response) as typeof fetch;
  }

  const stateDir = mkdtempSync(join(tmpdir(), "bt-build-"));
  try {
    const feed = makeFeedSource(now, {
      stateDir,
      url,
      userAgent: USER_AGENT,
      today: () => dateIn(TIME_ZONE, now()),
      ...(options.feedFile === undefined ? {} : { file: options.feedFile }),
      ...(download === undefined ? (options.fetch === undefined ? {} : { fetch: options.fetch }) : { fetch: download }),
    });
    const loaded = await feed.loaded().catch((thrown: unknown) => {
      throw new Error(asAppError(thrown)?.message ?? (thrown instanceof Error ? thrown.message : String(thrown)));
    });
    if (loaded.feed.trips.length === 0 || loaded.network.patterns.length === 0) throw new Error("the feed holds no trips; refusing to build a snapshot from it");
    if (current !== undefined && current.feed_version === loaded.feed.info.version && current.etag !== undefined && current.etag === (loaded.source.etag ?? null)) {
      return { built: false, summary: `${SERVER}: unchanged: feed ${loaded.feed.info.version} is the one the live data was built from` };
    }
    const written = writeDataObject({
      dir: options.out,
      server: SERVER,
      format: SNAPSHOT_FORMAT,
      ext: "snapshot",
      bytes: encodeIndex(loaded),
      source: {
        url: loaded.source.origin === "file" ? "" : url,
        etag: loaded.source.etag ?? null,
        last_modified: loaded.source.lastModified ?? null,
        feed_version: loaded.feed.info.version,
        calendar_start: loaded.feed.info.start,
        calendar_end: loaded.feed.info.end,
        feed_bytes: loaded.source.bytes,
      },
    });
    return {
      built: true,
      ...written,
      summary: `${SERVER}: feed ${loaded.feed.info.version} (${loaded.feed.info.start} to ${loaded.feed.info.end}), ${loaded.feed.trips.length} trips, ${written.bytes} bytes, ${written.storedBytes} gzipped, sha256 ${written.sha256.slice(0, 12)}, ${written.objectPath}`,
    };
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
};

export const readText = (path: string): string => readFileSync(path, "utf8");

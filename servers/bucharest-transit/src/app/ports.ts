import type { Feed } from "../domain/feed.js";
import type { Network } from "../domain/network.js";
import type { Place } from "../domain/places.js";
import type { TripUpdate } from "../domain/realtime.js";

/** Where the feed in memory came from and when it was last compared with the published one. */
export type FeedSource = {
  readonly url: string;
  /** "download" for a copy this server fetched and keeps on disk, "file" for a feed file it was pointed at. */
  readonly origin: "download" | "file";
  readonly etag: string | undefined;
  readonly lastModified: string | undefined;
  /** Epoch ms when the bytes in use were downloaded (or the file read). */
  readonly fetchedAt: number;
  /** Epoch ms of the last check against the publisher, 304 or 200. */
  readonly checkedAt: number;
  readonly bytes: number;
};

/** The feed, read and indexed. */
export type Loaded = {
  readonly feed: Feed;
  readonly network: Network;
  readonly places: readonly Place[];
  readonly source: FeedSource;
  /** Set when a check against the publisher failed and the copy on disk answers instead. */
  readonly stale?: string;
};

/** The static GTFS feed: read from disk or downloaded on first use, compared with the published one about weekly. */
export type FeedPort = {
  readonly loaded: () => Promise<Loaded>;
  /** The feed in memory, if any, without reading or fetching anything. */
  readonly peek: () => Loaded | undefined;
};

export type Alert = {
  readonly id: string;
  readonly cause: string;
  readonly effect: string;
  readonly severity: string;
  /** Language code to text; "" for an untagged translation. */
  readonly header: Readonly<Record<string, string>>;
  readonly description: Readonly<Record<string, string>>;
  readonly url: Readonly<Record<string, string>>;
  /** POSIX seconds; either end may be open. */
  readonly periods: readonly { readonly start: number | undefined; readonly end: number | undefined }[];
  /** GTFS ids the alert names. */
  readonly informed: readonly { readonly agency: string | undefined; readonly route: string | undefined; readonly stop: string | undefined; readonly trip: string | undefined }[];
};

export type AlertsSnapshot = { readonly fetchedAt: number; readonly feedTimestamp: number | undefined; readonly alerts: readonly Alert[] };

/** Live service alerts: read at most once a minute. */
export type AlertsPort = { readonly snapshot: () => Promise<AlertsSnapshot> };

export type TripUpdatesSnapshot = {
  readonly fetchedAt: number;
  readonly feedTimestamp: number | undefined;
  /** Updates by trip_id; a trip can have one per service day. */
  readonly trips: ReadonlyMap<string, readonly TripUpdate[]>;
  /** route_ids with at least one update, to tell a line the feed covers from one it does not. */
  readonly routes: ReadonlySet<string>;
};

/** Live predictions for trips under way or about to start: read at most once a minute. */
export type TripUpdatesPort = { readonly snapshot: () => Promise<TripUpdatesSnapshot> };

export type Deps = {
  readonly feed: FeedPort;
  readonly alerts: AlertsPort;
  readonly tripUpdates: TripUpdatesPort;
  readonly now: () => number;
  /** Bucharest's: every date and time in and out is local. */
  readonly timeZone: string;
};

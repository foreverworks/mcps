import type { Robots } from "../domain/robots.js";

/** A page as Airbnb sent it, and the host it came from. */
export type Fetched = { readonly html: string; readonly host: string; readonly fromCache: boolean };

/** airbnb.com, reached politely: one request at a time, spaced, cached and retried with backoff. */
export type AirbnbPort = {
  /** A page by path and query ("/rooms/123?check_in=..."); kept `ttlMs` for the same address. */
  readonly page: (pathAndQuery: string, ttlMs: number) => Promise<Fetched>;
  /**
   * One of the read-only GraphQL queries airbnb.com's own pages load after
   * the HTML (a persisted query: its name, its hash, its variables), with the
   * web key the page carries; kept `ttlMs`.
   */
  readonly query: (operation: string, hash: string, variables: unknown, key: string, currency: string, ttlMs: number) => Promise<{ readonly json: unknown; readonly fromCache: boolean }>;
  /** Airbnb's robots.txt rules for this server's User-Agent, read at most once a day. */
  readonly robots: () => Promise<Robots>;
};

export type Settings = {
  /** Where Airbnb is reached: https://www.airbnb.com, or a country domain. */
  readonly baseUrl: string;
  /** Prices are asked in this currency (ISO 4217) unless a call names another. */
  readonly currency: string;
  /** The operator accepted fetching pages Airbnb's robots.txt disallows (search pages). */
  readonly ignoreRobots: boolean;
  /** The User-Agent every request carries. */
  readonly userAgent: string;
};

export type Deps = {
  readonly airbnb: AirbnbPort;
  readonly settings: Settings;
  readonly now: () => number;
};

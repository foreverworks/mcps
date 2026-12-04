import type { Robots } from "../domain/robots.js";

/** A page as Airbnb sent it, and the host it came from. */
export type Fetched = { readonly html: string; readonly host: string; readonly fromCache: boolean };

/** airbnb.com, reached politely: one request at a time, spaced, cached and retried with backoff. */
export type AirbnbPort = {
  /**
   * A page by path and query ("/rooms/123?check_in=..."); kept `ttlMs` for the
   * same address. `validate` throws for an answer that is not the page (a
   * redirect stub, a page that lost its data): that answer is dropped from
   * the cache at once, so the next call asks Airbnb again.
   */
  readonly page: (pathAndQuery: string, ttlMs: number, validate: (html: string, host: string) => void) => Promise<Fetched>;
  /**
   * One of the read-only GraphQL queries airbnb.com's own pages load after
   * the HTML (a persisted query: its name, its hash, its variables), with the
   * web key the page carries; kept `ttlMs`. `validate` throws for an answer
   * with nothing to read (a retired query), which is then not kept.
   */
  readonly query: (operation: string, hash: string, variables: unknown, key: string, currency: string, ttlMs: number, validate: (json: unknown) => void) => Promise<{ readonly json: unknown; readonly fromCache: boolean }>;
  /**
   * Airbnb's robots.txt rules for this server's User-Agent, read at most once a
   * day. No robots.txt (404 or 410) means no rules, as RFC 9309 says; an answer
   * that is not a robots file fails and is not kept.
   */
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

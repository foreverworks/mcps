import { liveFetch, makeHttp, type HttpFailure, type HttpOptions, type HttpRequest, type Sleep } from "@foreverworks/mcp-kit";

import type { AirbnbPort, Fetched } from "../app/ports.js";
import { asAppError, drift, fail, notFound } from "../domain/errors.js";
import { isHandoffStub, redirected, redirectTargetOf } from "../domain/page.js";
import { looksLikeRobots, parseRobots, type Robots } from "../domain/robots.js";

/** Robots.txt changes rarely; Airbnb's own Cache-Control on it is about 14 hours. */
const ROBOTS_TTL_MS = 24 * 60 * 60_000;
/** At most this many pages are kept; the oldest goes first. A page is 0.5 to 1 MB of HTML, so this bounds memory near 50 MB. */
const MAX_KEPT = 60;
/** After Airbnb refuses or throttles us (403, or 429 that outlasts the retries), the next request waits this many intervals. */
const BLOCKED_BACKOFF_INTERVALS = 10;

const failureFor = (failure: HttpFailure): never => {
  switch (failure.kind) {
    case "transport":
      return fail({ kind: "api", status: 0, message: failure.message });
    case "rate_limited":
      return fail({ kind: "blocked", status: failure.status, message: `Airbnb asked to slow down (${failure.status})` });
    case "outcome_unknown":
      return fail({ kind: "api", status: failure.status, message: failure.message });
    case "rejected":
      if (failure.status === 404 || failure.status === 410) return fail(notFound("Airbnb has no such page (the listing may have been taken down)"));
      if (failure.status === 403) return fail({ kind: "blocked", status: 403, message: "Airbnb refused the request (403): it is blocking automated access from this address" });
      return fail({ kind: "api", status: failure.status, message: failure.message });
  }
};

/**
 * A persisted query's address, as airbnb.com's own pages send it:
 * /api/v3/<operation>/<hash>?operationName=...&variables=...&extensions=...
 * Pinned to English, like the pages.
 */
export const queryUrl = (baseUrl: string, operation: string, hash: string, variables: unknown, currency: string): string => {
  const params = new URLSearchParams({
    operationName: operation,
    locale: "en",
    currency,
    variables: JSON.stringify(variables),
    extensions: JSON.stringify({ persistedQuery: { version: 1, sha256Hash: hash } }),
  });
  return `${baseUrl}/api/v3/${operation}/${hash}?${params.toString()}`;
};

export type AirbnbOptions = HttpOptions & {
  readonly fetch?: typeof fetch;
  readonly baseUrl: string;
  readonly userAgent: string;
  /** The least time between two requests to Airbnb, so a busy agent never becomes a crawler. */
  readonly minIntervalMs: number;
  readonly now: () => number;
  readonly sleep?: Sleep;
};

/**
 * Airbnb over HTTPS, as a polite client: one request at a time and at least
 * `minIntervalMs` apart, whatever the callers do; a page asked again within
 * its time to live comes from memory; 429 and 5xx are retried with backoff
 * (the kit's curve, three attempts). Pages are asked in English, so the
 * parser reads one language; the currency is in each address.
 */
export const makeAirbnb = ({ fetch: injected, baseUrl, userAgent, minIntervalMs, now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), ...options }: AirbnbOptions): AirbnbPort => {
  const http: HttpRequest = makeHttp({
    service: "Airbnb",
    isRetryable: (status) => status === 429 || status >= 500,
    fail: failureFor,
    attempts: 3,
    timeoutMs: 30_000,
    headers: { "user-agent": userAgent, "accept-language": "en-US,en;q=0.9" },
    fetch: injected ?? liveFetch,
    sleep,
    ...options,
  });
  const host = new URL(baseUrl).host;

  // One request at a time, spaced: each waits for the one before it, then for the interval.
  // The interval runs from when a request settles, so a slow answer never leaves the next one no gap.
  let queue: Promise<unknown> = Promise.resolve();
  let nextAt = Number.NEGATIVE_INFINITY;
  const spaced = <T>(send: () => Promise<T>): Promise<T> => {
    const turn = queue.then(async () => {
      const wait = nextAt - now();
      if (wait > 0) await sleep(wait);
      let gap = minIntervalMs;
      try {
        return await send();
      } catch (error) {
        // Airbnb said stop: back well off before the next request, whoever asks.
        if (asAppError(error)?.kind === "blocked") gap = BLOCKED_BACKOFF_INTERVALS * minIntervalMs;
        throw error;
      } finally {
        nextAt = now() + gap;
      }
    });
    queue = turn.catch(() => undefined);
    return turn;
  };

  const kept = new Map<string, { readonly at: number; readonly ttl: number; readonly text: Promise<string> }>();
  /** Drops what was kept for an address, if it is still this answer and not a newer one. */
  const evict = (url: string, text: Promise<string>): void => {
    if (kept.get(url)?.text === text) kept.delete(url);
  };
  const cached = (url: string, ttlMs: number, headers: Readonly<Record<string, string>>): { readonly text: Promise<string>; readonly fromCache: boolean } => {
    const hit = kept.get(url);
    if (hit !== undefined && now() - hit.at < hit.ttl) return { text: hit.text, fromCache: true };
    const text = spaced(() => http<string>(url, { as: "text", headers }));
    kept.delete(url);
    kept.set(url, { at: now(), ttl: ttlMs, text });
    text.catch(() => evict(url, text));
    while (kept.size > MAX_KEPT) {
      const oldest = kept.keys().next().value;
      if (oldest === undefined) break;
      kept.delete(oldest);
    }
    return { text, fromCache: false };
  };

  const token = /^[A-Za-z0-9_-]+/.exec(userAgent)?.[0] ?? "*";
  /** When robots.txt was last found missing; a missing file is remembered like a read one. */
  let noRobotsAt: number | undefined;
  return {
    page: async (pathAndQuery, ttlMs, validate): Promise<Fetched> => {
      const url = `${baseUrl}${pathAndQuery}`;
      const { text, fromCache } = cached(url, ttlMs, { accept: "text/html,application/xhtml+xml" });
      const html = await text;
      try {
        validate(html, host);
      } catch (error) {
        evict(url, text);
        throw error;
      }
      return { html, host, fromCache };
    },
    query: async (operation, hash, variables, key, currency, ttlMs, validate) => {
      const url = queryUrl(baseUrl, operation, hash, variables, currency);
      const { text, fromCache } = cached(url, ttlMs, { accept: "application/json", "x-airbnb-api-key": key });
      let json: unknown;
      try {
        json = JSON.parse(await text);
      } catch {
        evict(url, text);
        return fail(drift(`Airbnb's ${operation} answered something that is not JSON`));
      }
      try {
        validate(json);
      } catch (error) {
        evict(url, text);
        throw error;
      }
      return { json, fromCache };
    },
    robots: async (): Promise<Robots> => {
      if (noRobotsAt !== undefined && now() - noRobotsAt < ROBOTS_TTL_MS) return { rules: [] };
      const url = `${baseUrl}/robots.txt`;
      const { text } = cached(url, ROBOTS_TTL_MS, { accept: "text/plain" });
      let body: string;
      try {
        body = await text;
      } catch (error) {
        // RFC 9309 section 2.3.1.3: a robots.txt that is not there (4xx, here 404 or 410) means no rules, so everything is allowed.
        if (asAppError(error)?.kind === "not_found") {
          noRobotsAt = now();
          return { rules: [] };
        }
        throw error;
      }
      if (!looksLikeRobots(body)) {
        // A 200 that is no robots file (the country handoff stub, a challenge page) says nothing about what is allowed: never keep it.
        evict(url, text);
        return isHandoffStub(body) ? fail(redirected(redirectTargetOf(body, host))) : fail(drift("robots.txt is not a robots file"));
      }
      return parseRobots(body, token);
    },
  };
};

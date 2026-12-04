import { addDays, daysBetween, isIsoDate } from "@foreverworks/mcp-kit";

import { drift, fail, inputError } from "../../domain/errors.js";
import { apiKeyOf, pageDataOf, type PageData } from "../../domain/page.js";
import { graphqlErrorOf, queryPath, type PersistedQuery } from "../../domain/queries.js";
import { allows } from "../../domain/robots.js";
import type { Deps } from "../ports.js";

/** Search results are kept ten minutes: prices move, but an agent often asks the same thing twice. */
export const SEARCH_TTL_MS = 10 * 60_000;
/** A listing page is kept thirty minutes. */
export const LISTING_TTL_MS = 30 * 60_000;
/** Airbnb sells stays up to about a year ahead. */
const MAX_AHEAD_DAYS = 500;
const MAX_NIGHTS = 365;

/** Today in UTC: good enough to refuse a stay in the past, which Airbnb refuses anyway. */
export const todayOf = (deps: Deps): string => new Date(deps.now()).toISOString().slice(0, 10);

/** Both dates or neither; check-in not in the past; check-out after it. */
export const checkedDates = (deps: Deps, checkIn: string | undefined, checkOut: string | undefined): { readonly checkIn?: string; readonly checkOut?: string; readonly nights?: number } => {
  if (checkIn === undefined && checkOut === undefined) return {};
  if (checkIn === undefined || checkOut === undefined) return fail(inputError("give both check_in and check_out, or neither"));
  if (!isIsoDate(checkIn) || !isIsoDate(checkOut)) return fail(inputError("dates are YYYY-MM-DD"));
  const today = todayOf(deps);
  // A day of slack: the caller may be a day ahead of UTC.
  if (checkIn < addDays(today, -1)) return fail(inputError(`check_in ${checkIn} is in the past`));
  if (checkIn > addDays(today, MAX_AHEAD_DAYS)) return fail(inputError(`check_in ${checkIn} is further ahead than Airbnb sells stays`));
  const nights = daysBetween(checkIn, checkOut);
  if (nights < 1) return fail(inputError("check_out must be after check_in"));
  if (nights > MAX_NIGHTS) return fail(inputError(`a stay is at most ${MAX_NIGHTS} nights`));
  return { checkIn, checkOut, nights };
};

/** Refuses, before anything but robots.txt is fetched, a path robots.txt disallows (unless the operator accepted that). */
const robotsAllow = async (deps: Deps, pathAndQuery: string): Promise<void> => {
  if (!deps.settings.ignoreRobots) {
    const verdict = allows(await deps.airbnb.robots(), pathAndQuery);
    if (!verdict.allowed) {
      const path = pathAndQuery.split("?", 1)[0] ?? pathAndQuery;
      return fail({
        kind: "robots",
        path,
        message:
          `Airbnb's robots.txt disallows ${path.startsWith("/s/") ? "search pages" : path} for automated clients (${verdict.rule ?? "a rule"}), and this server follows it. ` +
          "The operator can accept the risk by setting AIRBNB_IGNORE_ROBOTS=accept; Airbnb's Terms of Service (section 11.1) also forbid bots and scrapers, so that is a decision for whoever runs this server.",
      });
    }
  }
};

/**
 * Fetches a page, unless Airbnb's robots.txt disallows it and the operator
 * has not accepted that risk; then nothing is fetched but robots.txt itself.
 */
export const politePage = async (deps: Deps, pathAndQuery: string, ttlMs: number): Promise<{ readonly data: PageData; readonly url: string; readonly fromCache: boolean; readonly apiKey: string | undefined }> => {
  await robotsAllow(deps, pathAndQuery);
  // pageDataOf is also the validator: a stub or a page without data is not kept for the time to live.
  const page = await deps.airbnb.page(pathAndQuery, ttlMs, pageDataOf);
  return { data: pageDataOf(page.html, page.host), url: `${deps.settings.baseUrl}${pathAndQuery}`, fromCache: page.fromCache, apiKey: apiKeyOf(page.html) };
};

/**
 * Runs one of the read-only queries a page loads, with the web key that page
 * carries, under the same robots.txt check as a page. An answer with nothing
 * to read (most often a query Airbnb retired, PersistedQueryNotFound) fails
 * as drift and is not kept.
 */
export const politeQuery = async (deps: Deps, query: PersistedQuery, variables: unknown, key: string, currency: string, ttlMs: number): Promise<{ readonly json: unknown; readonly fromCache: boolean }> => {
  await robotsAllow(deps, queryPath(query));
  return deps.airbnb.query(query.operation, query.hash, variables, key, currency, ttlMs, (json) => {
    const error = graphqlErrorOf(json);
    if (error !== undefined) fail(drift(`Airbnb's ${query.operation} answered no data (${error}): airbnb.com may have replaced that query, so its hash in src/domain/queries.ts needs updating`));
  });
};

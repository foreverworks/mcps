import { addDays } from "@foreverworks/mcp-kit";

import { drift, fail } from "../../domain/errors.js";
import { parseListing } from "../../domain/listing.js";
import { cancellationPolicyOf } from "../../domain/policies.js";
import { POLICIES_QUERY, policiesVariables } from "../../domain/queries.js";
import { allows } from "../../domain/robots.js";
import { searchPath, stayQueryOf } from "../../domain/search.js";
import type { Deps } from "../ports.js";
import { LISTING_TTL_MS, politePage, politeQuery, todayOf } from "./guard.js";
import { roomPath } from "./listing.js";

/**
 * A public listing whose page carries every section the parser reads (house
 * rules, amenities, host, location). Any listing works; pass another when this
 * one is taken down.
 */
export const HEALTH_LISTING = "29990558";

const SAMPLE_SEARCH = { place: "Lisbon, Portugal", adults: 2, children: 0, infants: 0, pets: 0, priceBasis: "total" as const, currency: "USD" };

/**
 * Whether Airbnb answers in the shape this server reads: its robots.txt
 * (what it allows today), one listing page parsed in full, and the
 * cancellation policy query that page runs, for two nights a month ahead (a
 * query Airbnb retired fails here). Three requests at most, all cached. Search pages are not fetched here; their parser is
 * held to saved pages by the tests.
 */
export const health = async (deps: Deps, args: { readonly listingId?: string | undefined }) => {
  const robots = await deps.airbnb.robots();
  const searchVerdict = allows(robots, searchPath(SAMPLE_SEARCH));
  const id = args.listingId ?? HEALTH_LISTING;
  const path = roomPath(id, stayQueryOf({ adults: 1, children: 0, infants: 0, pets: 0 }), deps.settings.currency);
  const listingVerdict = allows(robots, path);
  const { data, fromCache, apiKey } = await politePage(deps, path, LISTING_TTL_MS);
  const parsed = parseListing(data, id);
  if (apiKey === undefined) return fail(drift("the listing page no longer carries the web key its own queries use (api_config.key)"));
  const checkIn = addDays(todayOf(deps), 30);
  const policies = await politeQuery(deps, POLICIES_QUERY, policiesVariables({ id, checkIn, checkOut: addDays(checkIn, 2), adults: 1, children: 0, infants: 0, pets: 0 }), apiKey, deps.settings.currency, LISTING_TTL_MS);
  const cancellation = cancellationPolicyOf(policies.json);
  const missing = [
    parsed.title === undefined ? "title" : undefined,
    parsed.rating === undefined && parsed.review_count === undefined ? "rating" : undefined,
    parsed.amenities.available.length === 0 ? "amenities" : undefined,
    parsed.house_rules.length === 0 ? "house rules" : undefined,
    parsed.location.latitude === undefined ? "coordinates" : undefined,
    parsed.description === undefined ? "description" : undefined,
    cancellation === undefined ? "cancellation policy" : undefined,
  ].filter((m): m is string => m !== undefined);
  return {
    ok: true as const,
    base_url: deps.settings.baseUrl,
    user_agent: deps.settings.userAgent,
    robots: {
      search_allowed: searchVerdict.allowed,
      ...(searchVerdict.rule === undefined ? {} : { search_rule: searchVerdict.rule }),
      listing_allowed: listingVerdict.allowed,
      ignored_by_operator: deps.settings.ignoreRobots,
    },
    search_enabled: searchVerdict.allowed || deps.settings.ignoreRobots,
    listing: { id, title: parsed.title, house_rules: parsed.house_rules.reduce((n, g) => n + g.items.length, 0), amenities: parsed.amenities.available.reduce((n, g) => n + g.items.length, 0), cancellation_policy: cancellation?.summary, cached: fromCache && policies.fromCache },
    ...(missing.length === 0 ? {} : { warning: `the listing page parsed, but without ${missing.join(", ")}: Airbnb may have moved them, or this listing lacks them; try another listing_id` }),
  };
};

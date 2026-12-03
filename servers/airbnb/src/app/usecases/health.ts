import { parseListing } from "../../domain/listing.js";
import { allows } from "../../domain/robots.js";
import { searchPath, stayQueryOf } from "../../domain/search.js";
import type { Deps } from "../ports.js";
import { LISTING_TTL_MS, politePage } from "./guard.js";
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
 * (what it allows today), and one listing page parsed in full. Two requests
 * at most, both cached. Search pages are not fetched here; their parser is
 * held to saved pages by the tests.
 */
export const health = async (deps: Deps, args: { readonly listingId?: string | undefined }) => {
  const robots = await deps.airbnb.robots();
  const searchVerdict = allows(robots, searchPath(SAMPLE_SEARCH));
  const id = args.listingId ?? HEALTH_LISTING;
  const listingVerdict = allows(robots, roomPath(id, stayQueryOf({ adults: 1, children: 0, infants: 0, pets: 0 }), "USD"));
  const { data, fromCache } = await politePage(deps, roomPath(id, stayQueryOf({ adults: 1, children: 0, infants: 0, pets: 0 }), deps.settings.currency), LISTING_TTL_MS);
  const parsed = parseListing(data, id);
  const missing = [
    parsed.title === undefined ? "title" : undefined,
    parsed.rating === undefined && parsed.review_count === undefined ? "rating" : undefined,
    parsed.amenities.available.length === 0 ? "amenities" : undefined,
    parsed.house_rules.length === 0 ? "house rules" : undefined,
    parsed.location.latitude === undefined ? "coordinates" : undefined,
    parsed.description === undefined ? "description" : undefined,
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
    listing: { id, title: parsed.title, house_rules: parsed.house_rules.reduce((n, g) => n + g.items.length, 0), amenities: parsed.amenities.available.reduce((n, g) => n + g.items.length, 0), cached: fromCache },
    ...(missing.length === 0 ? {} : { warning: `the listing page parsed, but without ${missing.join(", ")}: Airbnb may have moved them, or this listing lacks them; try another listing_id` }),
  };
};

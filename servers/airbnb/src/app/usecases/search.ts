import { fail, inputError } from "../../domain/errors.js";
import { parseSearch, type PriceBasis, type RoomType, searchPath, type SearchQuery } from "../../domain/search.js";
import type { Deps } from "../ports.js";
import { checkedDates, politePage, SEARCH_TTL_MS } from "./guard.js";

export type SearchArgs = {
  readonly place?: string | undefined;
  readonly placeId?: string | undefined;
  readonly box?: SearchQuery["box"];
  readonly checkIn?: string | undefined;
  readonly checkOut?: string | undefined;
  readonly adults: number;
  readonly children: number;
  readonly infants: number;
  readonly pets: number;
  readonly priceMin?: number | undefined;
  readonly priceMax?: number | undefined;
  readonly priceBasis: PriceBasis;
  readonly roomType?: RoomType | undefined;
  readonly cursor?: string | undefined;
  readonly currency?: string | undefined;
};

/** One page of stays for a place and dates, as airbnb.com shows them, with the cursor of the next page. */
export const search = async (deps: Deps, args: SearchArgs) => {
  if (args.place === undefined && args.placeId === undefined && args.box === undefined) return fail(inputError("give a place, a place_id or a box to search in"));
  if (args.box !== undefined && (args.box.north <= args.box.south || args.box.east === args.box.west)) return fail(inputError("box: north must be above south, and east differ from west"));
  if (args.priceMin !== undefined && args.priceMax !== undefined && args.priceMin > args.priceMax) return fail(inputError("price_min is above price_max"));
  const dates = checkedDates(deps, args.checkIn, args.checkOut);
  const currency = (args.currency ?? deps.settings.currency).toUpperCase();
  const query: SearchQuery = { ...args, checkIn: dates.checkIn, checkOut: dates.checkOut, currency };
  const path = searchPath(query);
  const { data, url, fromCache } = await politePage(deps, path, SEARCH_TTL_MS);
  const page = parseSearch(data, query, deps.settings.baseUrl);
  return {
    ok: true as const,
    location: page.location,
    check_in: dates.checkIn,
    check_out: dates.checkOut,
    nights: dates.nights,
    guests: { adults: args.adults, children: args.children, infants: args.infants, pets: args.pets },
    currency,
    count: page.results.length,
    results: page.results,
    ...(page.nextCursor === undefined ? {} : { next_cursor: page.nextCursor }),
    note:
      dates.nights === undefined
        ? "No dates: prices are Airbnb's guide prices; give check_in and check_out for the price of a stay."
        : "price.total is what Airbnb shows for the whole stay, taxes and fees as it states them in the breakdown.",
    source: url,
    cached: fromCache,
  };
};

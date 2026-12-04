import { drift, fail, inputError } from "../../domain/errors.js";
import { listingNumberOf } from "../../domain/ids.js";
import { parseListing } from "../../domain/listing.js";
import { arrivalOf, cancellationPolicyOf, stayPriceOf } from "../../domain/policies.js";
import { BOOK_IT_QUERY, bookItVariables, POLICIES_QUERY, policiesVariables, type QueryStay } from "../../domain/queries.js";
import { stayQueryOf } from "../../domain/search.js";
import type { Deps } from "../ports.js";
import { checkedDates, LISTING_TTL_MS, politePage, politeQuery } from "./guard.js";

export type ListingArgs = {
  readonly id: string;
  readonly checkIn?: string | undefined;
  readonly checkOut?: string | undefined;
  readonly adults: number;
  readonly children: number;
  readonly infants: number;
  readonly pets: number;
  readonly currency?: string | undefined;
};

/** The listing page a guest would open, for the dates and guests given. */
export const roomPath = (id: string, stay: string, currency: string): string => `/rooms/${id}${stay}&currency=${encodeURIComponent(currency)}&locale=en`;

/**
 * The cancellation policy and the price for a stay: the two queries the
 * listing page itself runs once dates are picked, with the key the page carries.
 */
export const stayTerms = async (deps: Deps, key: string | undefined, stay: QueryStay, currency: string) => {
  if (key === undefined) return fail(drift("the listing page no longer carries the web key its own queries use (api_config.key)"));
  const policies = await politeQuery(deps, POLICIES_QUERY, policiesVariables(stay), key, currency, LISTING_TTL_MS);
  const bookIt = await politeQuery(deps, BOOK_IT_QUERY, bookItVariables(stay), key, currency, LISTING_TTL_MS);
  return {
    cancellation_policy: cancellationPolicyOf(policies.json),
    check_in_out: arrivalOf(policies.json),
    price: stayPriceOf(bookIt.json, currency),
    fromCache: policies.fromCache && bookIt.fromCache,
  };
};

/** One listing in full: what a guest reads on its page before booking. */
export const listing = async (deps: Deps, args: ListingArgs) => {
  const id = listingNumberOf(args.id);
  if (id === undefined) return fail(inputError("id is the number in airbnb.com/rooms/<number>, or that link"));
  const dates = checkedDates(deps, args.checkIn, args.checkOut);
  const currency = (args.currency ?? deps.settings.currency).toUpperCase();
  const stay = stayQueryOf({ ...args, checkIn: dates.checkIn, checkOut: dates.checkOut });
  const { data, fromCache, apiKey } = await politePage(deps, roomPath(id, stay, currency), LISTING_TTL_MS);
  const parsed = parseListing(data, id);
  const terms =
    dates.checkIn === undefined || dates.checkOut === undefined
      ? undefined
      : await stayTerms(deps, apiKey, { id, checkIn: dates.checkIn, checkOut: dates.checkOut, adults: args.adults, children: args.children, infants: args.infants, pets: args.pets }, currency);
  return {
    ok: true as const,
    ...parsed,
    ...(terms === undefined
      ? { note: "Give check_in and check_out for the cancellation policy and the price of the stay: Airbnb states both for dates." }
      : {
          cancellation_policy: terms.cancellation_policy,
          check_in_out: terms.check_in_out,
          price: terms.price,
          ...(terms.cancellation_policy === undefined || terms.price === undefined
            ? { note: `Airbnb answered for these dates without ${[terms.cancellation_policy === undefined ? "a cancellation policy" : undefined, terms.price === undefined ? "a price" : undefined].filter((w) => w !== undefined).join(" or ")}: the listing may not take bookings for them, or Airbnb changed the answer (run health).` }
            : {}),
        }),
    check_in: dates.checkIn,
    check_out: dates.checkOut,
    nights: dates.nights,
    guests: { adults: args.adults, children: args.children, infants: args.infants, pets: args.pets },
    url: `${deps.settings.baseUrl}/rooms/${id}${stay}`,
    cached: fromCache && (terms?.fromCache ?? true),
  };
};

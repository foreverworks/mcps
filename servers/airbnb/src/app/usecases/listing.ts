import { fail, inputError } from "../../domain/errors.js";
import { listingNumberOf } from "../../domain/ids.js";
import { parseListing } from "../../domain/listing.js";
import { stayQueryOf } from "../../domain/search.js";
import type { Deps } from "../ports.js";
import { checkedDates, LISTING_TTL_MS, politePage } from "./guard.js";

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

/** One listing in full: what a guest reads on its page before booking. */
export const listing = async (deps: Deps, args: ListingArgs) => {
  const id = listingNumberOf(args.id);
  if (id === undefined) return fail(inputError("id is the number in airbnb.com/rooms/<number>, or that link"));
  const dates = checkedDates(deps, args.checkIn, args.checkOut);
  const currency = (args.currency ?? deps.settings.currency).toUpperCase();
  const stay = stayQueryOf({ ...args, checkIn: dates.checkIn, checkOut: dates.checkOut });
  const { data, fromCache } = await politePage(deps, roomPath(id, stay, currency), LISTING_TTL_MS);
  const parsed = parseListing(data, id);
  return {
    ok: true as const,
    ...parsed,
    check_in: dates.checkIn,
    check_out: dates.checkOut,
    nights: dates.nights,
    guests: { adults: args.adults, children: args.children, infants: args.infants, pets: args.pets },
    url: `${deps.settings.baseUrl}/rooms/${id}${stay}`,
    cached: fromCache,
  };
};

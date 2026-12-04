import { drift, fail, inputError } from "./errors.js";
import { listingIdOf } from "./ids.js";
import { type Price, priceOf } from "./money.js";
import { at, list, num, operation, type PageData, text, ugc } from "./page.js";

/** What a search asks Airbnb for; dates are YYYY-MM-DD, prices whole units of `currency`. */
export type SearchQuery = {
  readonly place?: string | undefined;
  readonly placeId?: string | undefined;
  readonly box?: { readonly north: number; readonly east: number; readonly south: number; readonly west: number } | undefined;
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
  readonly currency: string;
};

export const PRICE_BASES = ["total", "nightly"] as const;
export type PriceBasis = (typeof PRICE_BASES)[number];

export const ROOM_TYPES = ["entire_home", "private_room", "hotel_room", "shared_room"] as const;
export type RoomType = (typeof ROOM_TYPES)[number];

/** The values Airbnb's own filter sends in `room_types[]`. */
const ROOM_TYPE_PARAM: Readonly<Record<RoomType, string>> = {
  entire_home: "Entire home/apt",
  private_room: "Private room",
  hotel_room: "Hotel room",
  shared_room: "Shared room",
};

/** Airbnb's `price_filter_input_type`: 2 filters on the stay's total, 0 on the nightly rate (read from its filter panel, 2026-12). */
const PRICE_BASIS_PARAM: Readonly<Record<PriceBasis, string>> = { total: "2", nightly: "0" };

/**
 * "Lisbon, Portugal" as the path segment Airbnb's own links use: "Lisbon--Portugal".
 * A place that is empty, only dots, or has a "." or ".." segment is not a
 * place and would make the address climb out of /s/: input error, nothing fetched.
 */
const placeSegment = (place: string): string => {
  const trimmed = place.trim();
  if (trimmed === "" || /^[.\s]+$/.test(trimmed) || trimmed.split("/").some((part) => part.trim() === "." || part.trim() === "..")) {
    return fail(inputError("place is not a place name: give a city, an address or a region, such as 'Lisbon, Portugal'"));
  }
  return encodeURIComponent(trimmed.replace(/\s*,\s*/g, "--").replace(/\s+/g, "-"));
};

/**
 * The search page's path and query, as airbnb.com's own search builds it.
 * A place is geocoded by Airbnb itself; a place id is a Google place id, the
 * one Airbnb's own autocomplete sends; a box searches a map area.
 */
export const searchPath = (q: SearchQuery): string => {
  const params = new URLSearchParams();
  const add = (key: string, value: string | number | undefined): void => {
    if (value !== undefined) params.append(key, String(value));
  };
  add("refinement_paths[]", "/homes");
  add("checkin", q.checkIn);
  add("checkout", q.checkOut);
  add("adults", q.adults);
  if (q.children > 0) add("children", q.children);
  if (q.infants > 0) add("infants", q.infants);
  if (q.pets > 0) add("pets", q.pets);
  if (q.priceMin !== undefined || q.priceMax !== undefined) add("price_filter_input_type", PRICE_BASIS_PARAM[q.priceBasis]);
  add("price_min", q.priceMin);
  add("price_max", q.priceMax);
  if (q.roomType !== undefined) add("room_types[]", ROOM_TYPE_PARAM[q.roomType]);
  add("place_id", q.placeId);
  if (q.box !== undefined) {
    add("ne_lat", q.box.north);
    add("ne_lng", q.box.east);
    add("sw_lat", q.box.south);
    add("sw_lng", q.box.west);
    add("search_by_map", "true");
  }
  add("cursor", q.cursor);
  add("currency", q.currency);
  add("locale", "en");
  return `/s/${q.place === undefined ? "homes" : `${placeSegment(q.place)}/homes`}?${params.toString()}`;
};

export type PriceLine = { readonly description: string; readonly price: Price | undefined };

export type StayResult = {
  readonly id: string;
  readonly url: string;
  readonly title: string | undefined;
  readonly name: string | undefined;
  readonly price: {
    readonly total: Price | undefined;
    readonly original_total?: Price;
    readonly qualifier: string | undefined;
    readonly breakdown: readonly PriceLine[];
    readonly currency: string;
  };
  readonly rating: number | undefined;
  readonly review_count: number | undefined;
  readonly coordinates: { readonly latitude: number; readonly longitude: number } | undefined;
  readonly badges: readonly string[];
  readonly guest_favorite: boolean;
  readonly superhost: boolean;
  readonly rooms: readonly string[];
  readonly host_type: string | undefined;
  readonly perks: readonly string[];
};

export type SearchPage = {
  readonly results: readonly StayResult[];
  readonly nextCursor: string | undefined;
  readonly location: string | undefined;
};

/** "4.92 out of 5 average rating,  742 reviews" as numbers; "New" or no reviews as none. */
export const ratingOf = (label: string | undefined): { readonly rating: number | undefined; readonly reviews: number | undefined } => {
  if (label === undefined) return { rating: undefined, reviews: undefined };
  const rating = /(\d+(?:\.\d+)?)\s+out of 5/.exec(label)?.[1];
  const reviews = /([\d,]+)\s+reviews?/.exec(label)?.[1];
  return { rating: rating === undefined ? undefined : Number(rating), reviews: reviews === undefined ? undefined : Number(reviews.replaceAll(",", "")) };
};

const lineItems = (explanation: unknown): readonly PriceLine[] =>
  list(at(explanation, "priceDetails")).flatMap((group) =>
    list(at(group, "items")).flatMap((item) => {
      const description = text(at(item, "description"));
      return description === undefined ? [] : [{ description, price: priceOf(text(at(item, "priceString"))) }];
    }),
  );

/** The original price of the explanation's "Total" line, exact to the cent ("€261.97"), when Airbnb shows a discount. */
const originalTotalOf = (explanation: unknown): string | undefined =>
  list(at(explanation, "priceDetails"))
    .flatMap((group) => list(at(group, "items")))
    .map((item) => (text(at(item, "description"))?.toLowerCase() === "total" ? text(at(item, "originalPriceString")) : undefined))
    .find((s) => s !== undefined);

/** A StructuredDisplayPrice, as search results and a listing's booking box both carry it. */
export const displayPriceOf = (display: unknown, currency: string): StayResult["price"] => {
  const primary = at(display, "primaryLine");
  const shown = text(at(primary, "discountedPrice")) ?? text(at(primary, "price"));
  const explanation = at(display, "explanationData");
  const original = priceOf(originalTotalOf(explanation)) ?? priceOf(text(at(primary, "originalPrice")));
  const breakdown = lineItems(explanation);
  // The explanation's own "Total" line is exact to the cent; the headline is rounded to whole units.
  const total = breakdown.find((line) => line.description.toLowerCase() === "total")?.price ?? priceOf(shown);
  return {
    total,
    ...(original === undefined ? {} : { original_total: original }),
    qualifier: text(at(primary, "qualifier")),
    breakdown: breakdown.filter((line) => line.description.toLowerCase() !== "total"),
    currency,
  };
};

const messages = (lines: unknown): readonly string[] => list(lines).flatMap((m) => text(at(m, "body")) ?? []);

const resultOf = (raw: unknown, base: string, currency: string, stayQuery: string): StayResult | undefined => {
  const graphId = text(at(raw, "demandStayListing", "id"));
  const id = graphId === undefined ? undefined : listingIdOf(graphId);
  if (id === undefined) return undefined;
  const { rating, reviews } = ratingOf(text(at(raw, "avgRatingA11yLabel")));
  const latitude = num(at(raw, "demandStayListing", "location", "coordinate", "latitude"));
  const longitude = num(at(raw, "demandStayListing", "location", "coordinate", "longitude"));
  const badges = list(at(raw, "badges")).flatMap((b) => text(at(b, "text")) ?? []);
  const badgeTypes = list(at(raw, "badges")).flatMap((b) => text(at(b, "loggingContext", "badgeType")) ?? []);
  const secondary = messages(at(raw, "structuredContent", "secondaryLine"));
  return {
    id,
    url: `${base}/rooms/${id}${stayQuery}`,
    title: text(at(raw, "title")),
    name: ugc(at(raw, "nameLocalized")) ?? text(at(raw, "subtitle")),
    price: displayPriceOf(at(raw, "structuredDisplayPrice"), currency),
    rating,
    review_count: reviews,
    coordinates: latitude === undefined || longitude === undefined ? undefined : { latitude, longitude },
    badges,
    guest_favorite: badgeTypes.some((t) => t.includes("GUEST_FAVORITE")) || badges.some((b) => /guest favou?rite/i.test(b)),
    superhost: badges.some((b) => /superhost/i.test(b)),
    rooms: messages(at(raw, "structuredContent", "primaryLine")),
    host_type: secondary.find((line) => /host$/i.test(line)),
    perks: list(at(raw, "paymentMessages")).flatMap((m) => text(at(m, "text")) ?? []),
  };
};

/** The dates and guests a listing link carries, so it opens priced as searched. */
export const stayQueryOf = (q: Pick<SearchQuery, "checkIn" | "checkOut" | "adults" | "children" | "infants" | "pets">): string => {
  const params = new URLSearchParams();
  if (q.checkIn !== undefined) params.set("check_in", q.checkIn);
  if (q.checkOut !== undefined) params.set("check_out", q.checkOut);
  params.set("adults", String(q.adults));
  if (q.children > 0) params.set("children", String(q.children));
  if (q.infants > 0) params.set("infants", String(q.infants));
  if (q.pets > 0) params.set("pets", String(q.pets));
  return `?${params.toString()}`;
};

/** The results of a search page, and the cursor of the page after it. */
export const parseSearch = (data: PageData, q: SearchQuery, base: string): SearchPage => {
  const results = at(operation(data, "StaysSearch"), "presentation", "staysSearch", "results");
  const raw = at(results, "searchResults");
  if (!Array.isArray(raw)) return parseFailure("the search data has no searchResults list");
  const stayQuery = stayQueryOf(q);
  const parsed = raw.flatMap((r) => resultOf(r, base, q.currency, stayQuery) ?? []);
  if (raw.length > 0 && parsed.length === 0) return parseFailure("no search result carries a listing id");
  const cursors = list(at(results, "paginationInfo", "pageCursors")).flatMap((c) => text(c) ?? []);
  const here = q.cursor === undefined ? 0 : cursors.indexOf(q.cursor);
  const nextPageCursor = text(at(results, "paginationInfo", "nextPageCursor"));
  // A cursor Airbnb did not list for this page has no known successor but the one it names.
  const next = here < 0 ? nextPageCursor : (cursors[here + 1] ?? nextPageCursor);
  return {
    results: parsed,
    nextCursor: next,
    location: text(at(results, "loggingMetadata", "remarketingLoggingData", "canonicalLocation")),
  };
};

const parseFailure = (message: string): never => fail(drift(message));

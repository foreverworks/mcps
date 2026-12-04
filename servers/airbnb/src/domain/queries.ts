/**
 * The two read-only GraphQL queries a listing page loads after its HTML, as
 * airbnb.com's own browser code sends them: persisted queries, named and
 * pinned by the hash of their text. When Airbnb ships a new version of a query
 * the old hash stops answering (PersistedQueryNotFound), and `health` says so.
 */

/** A persisted query: its operation name and the hash Airbnb knows it by. */
export type PersistedQuery = { readonly operation: string; readonly hash: string };

/** The cancellation policy and house rules for a stay (what the page's "Things to know" opens). */
export const POLICIES_QUERY: PersistedQuery = {
  operation: "StaysPdpPoliciesQuery",
  hash: "adedf8bcd5360b57482fd7b976e31c9c731f433f03a2e6e87539a6e06d2983a9",
};

/** The booking box: the price for the dates and guests, with its breakdown. */
export const BOOK_IT_QUERY: PersistedQuery = {
  operation: "StaysPdpBookItQuery",
  hash: "01634e8ff8ed0370e62ecda4e109f22498f176a447962fd7d1c10b519b61267e",
};

/** The address a query is sent to; robots.txt is checked against it like a page. */
export const queryPath = (query: PersistedQuery): string => `/api/v3/${query.operation}/${query.hash}`;

/** Airbnb's global id for a listing: base64 of "DemandStayListing:<number>". */
export const stayListingIdOf = (id: string): string => Buffer.from(`DemandStayListing:${id}`, "utf8").toString("base64");

export type QueryStay = {
  readonly id: string;
  readonly checkIn: string;
  readonly checkOut: string;
  readonly adults: number;
  readonly children: number;
  readonly infants: number;
  readonly pets: number;
};

export const policiesVariables = (stay: QueryStay) => ({
  id: stayListingIdOf(stay.id),
  checkIn: stay.checkIn,
  checkOut: stay.checkOut,
  selectedCancellationPolicyId: null,
  selectedBookableOptionId: null,
  includeVettedHouseRulesFields: true,
});

/** Guest counts as the booking box sends them: a count of zero is left out, as the page does. */
const guestCountsOf = (stay: QueryStay) => ({
  numberOfAdults: stay.adults,
  ...(stay.children > 0 ? { numberOfChildren: stay.children } : {}),
  ...(stay.infants > 0 ? { numberOfInfants: stay.infants } : {}),
  ...(stay.pets > 0 ? { numberOfPets: stay.pets } : {}),
});

export const bookItVariables = (stay: QueryStay) => {
  const dateRange = { startDate: stay.checkIn, endDate: stay.checkOut };
  return {
    id: stayListingIdOf(stay.id),
    dateRange,
    guestCounts: guestCountsOf(stay),
    includePdpMigrationBookItCalendarSheetFragment: false,
    includePdpMigrationBookItFloatingFooterFragment: false,
    includePdpMigrationBookItNavFragment: false,
    includePdpMigrationBookItSidebarFragment: true,
    includeGalleryBookItCtaFragment: false,
    includeGalleryBookItCalendarSheetFragment: false,
    includeOverviewMerchandisingTipsFragment: false,
    includeStaysPdpPriceHeatmapFragment: false,
    priceHeatmapDateRange: dateRange,
    p3ImpressionId: null,
    selectedCancellationPolicyId: null,
    causeId: null,
    selectedGuestOptionId: null,
    selectedBookableOptionId: null,
    federatedSearchId: null,
    interactionType: null,
    logEntityPricingViewEvent: false,
  };
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Why a GraphQL answer carries nothing to read, as one line
 * ("PersistedQueryNotFound: ..."), or undefined when it has data. Errors beside
 * data (a field Airbnb could not fill) leave the rest readable.
 */
export const graphqlErrorOf = (json: unknown): string | undefined => {
  if (!isRecord(json)) return "the answer is not a JSON object";
  if (isRecord(json["data"])) return undefined;
  const errors = json["errors"];
  if (!Array.isArray(errors) || errors.length === 0) return "the answer has no data";
  const first: unknown = errors[0];
  if (!isRecord(first)) return "an error without a message";
  const extensions = first["extensions"];
  const code = isRecord(extensions) && typeof extensions["code"] === "string" ? extensions["code"] : undefined;
  const message = typeof first["message"] === "string" ? first["message"] : undefined;
  return [code, message].filter((s) => s !== undefined && s !== "").join(": ") || "an error without a message";
};

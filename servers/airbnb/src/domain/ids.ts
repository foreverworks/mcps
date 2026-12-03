/**
 * Airbnb's GraphQL ids are base64 of "<Type>:<number>"; the number is the one
 * in airbnb.com/rooms/<number>, and the only id a person ever sees.
 */
export const listingIdOf = (graphId: string): string | undefined => {
  const decoded = Buffer.from(graphId, "base64").toString("utf8");
  const match = /^[A-Za-z]+:(\d+)$/.exec(decoded);
  return match?.[1];
};

/** The GraphQL id of a listing number, as the listing page's own queries name it. */
export const graphIdOf = (listingId: string): string => Buffer.from(`DemandStayListing:${listingId}`, "utf8").toString("base64");

/** A listing id as a person gives it: the number, or any airbnb.<tld>/rooms/<number> link. */
export const LISTING_ID = /^(?:\d{1,25}|https?:\/\/[^/\s]*airbnb\.[a-z.]{2,12}\/rooms\/(?:plus\/)?\d{1,25}\S*)$/i;

export const listingNumberOf = (given: string): string | undefined => {
  const trimmed = given.trim();
  if (/^\d{1,25}$/.test(trimmed)) return trimmed;
  return /\/rooms\/(?:plus\/)?(\d{1,25})/.exec(trimmed)?.[1];
};

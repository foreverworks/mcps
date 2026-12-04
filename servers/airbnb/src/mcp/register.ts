import { isIsoDate, type McpServer, type OutputOf } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Deps } from "../app/ports.js";
import { health } from "../app/usecases/health.js";
import { listing } from "../app/usecases/listing.js";
import { search } from "../app/usecases/search.js";
import { LISTING_ID } from "../domain/ids.js";
import { PRICE_BASES, ROOM_TYPES } from "../domain/search.js";
import { handled } from "./envelope.js";
import { HEALTH_OUTPUT, LISTING_OUTPUT, SEARCH_OUTPUT } from "./outputs.js";

const day = z.string().trim().refine(isIsoDate, { message: "a calendar date, YYYY-MM-DD" });
const currency = z.string().trim().regex(/^[A-Za-z]{3}$/, "an ISO 4217 code").optional().describe("ISO 4217 code for prices (EUR, USD, RON ...); default the server's AIRBNB_CURRENCY.");
const guestCounts = {
  adults: z.number().int().min(1).max(16).default(1).describe("Guests 13 and over."),
  children: z.number().int().min(0).max(15).default(0).describe("Ages 2 to 12."),
  infants: z.number().int().min(0).max(5).default(0).describe("Under 2."),
  pets: z.number().int().min(0).max(5).default(0).describe("Pets coming along; listings that refuse pets drop out."),
};
const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);

/** The whole tool surface. */
export const registerAll = (server: McpServer, deps: Deps): void => {
  server.registerTool(
    "health",
    {
      title: "Health",
      description:
        "Whether Airbnb answers in the shape this server reads: what its robots.txt allows today (and so whether search is enabled), one listing " +
        "page read in full, and that page's cancellation policy query. A failure here means Airbnb changed its pages, or is refusing this address.",
      inputSchema: {
        listing_id: z.string().trim().regex(/^\d{1,25}$/).optional().describe("A listing to read instead of the built-in sample, by its number."),
      },
      outputSchema: HEALTH_OUTPUT,
    },
    handled((a): Promise<OutputOf<typeof HEALTH_OUTPUT>> => health(deps, { listingId: a.listing_id })),
  );

  server.registerTool(
    "search",
    {
      title: "Search Airbnb stays",
      description:
        "Stays on Airbnb for a place, dates and guests, one page (about 18) at a time, as airbnb.com lists them: id, link, the total for the stay with " +
        "its breakdown, rating and review count, coordinates, badges (Guest favorite, Superhost), rooms and Airbnb's pills (Free cancellation). " +
        "Give a place in words (Airbnb geocodes it), a Google place_id, or a map box. Then call listing with an id for house rules, amenities and " +
        "the rest. Airbnb's robots.txt disallows search pages: this tool refuses unless the server's operator has opted in.",
      inputSchema: {
        place: z.string().trim().min(2).max(120).optional().describe('Where, as you would type it on airbnb.com: "Lisbon, Portugal", "Alfama, Lisbon".'),
        place_id: z.string().trim().min(10).max(300).optional().describe("A Google Maps place id, as Airbnb's own search box sends it."),
        box: z
          .strictObject({ north: latitude, east: longitude, south: latitude, west: longitude })
          .optional()
          .describe("A map area in degrees: only stays inside it."),
        check_in: day.optional().describe("YYYY-MM-DD. With check_out, prices are for the whole stay."),
        check_out: day.optional().describe("YYYY-MM-DD, after check_in."),
        ...guestCounts,
        price_min: z.number().int().min(0).optional().describe("Whole units of the currency."),
        price_max: z.number().int().min(1).optional().describe("Whole units of the currency."),
        price_basis: z.enum(PRICE_BASES).default("total").describe("What price_min and price_max bound: the stay's total, or the nightly rate."),
        room_type: z.enum(ROOM_TYPES).optional().describe("Only this kind of place."),
        cursor: z.string().trim().max(600).optional().describe("next_cursor from the previous page, with the same other arguments."),
        currency,
      },
      outputSchema: SEARCH_OUTPUT,
    },
    handled(
      (a): Promise<OutputOf<typeof SEARCH_OUTPUT>> =>
        search(deps, {
          place: a.place,
          placeId: a.place_id,
          box: a.box,
          checkIn: a.check_in,
          checkOut: a.check_out,
          adults: a.adults,
          children: a.children,
          infants: a.infants,
          pets: a.pets,
          priceMin: a.price_min,
          priceMax: a.price_max,
          priceBasis: a.price_basis,
          roomType: a.room_type,
          cursor: a.cursor,
          currency: a.currency,
        }),
    ),
  );

  server.registerTool(
    "listing",
    {
      title: "Read an Airbnb listing",
      description:
        "One Airbnb listing in full, as its page shows it to a guest: title and kind of place, capacity and rooms, rating with review count and the " +
        "per-category ratings, the host (Superhost, years hosting, response rate), area and coordinates, the description, highlights, amenities " +
        "(available, and what is not offered), house rules, safety and property notes, and the link for the dates and guests given. With check_in " +
        "and check_out it also answers the cancellation policy for that stay (each deadline and its refund), check-in and check-out times, and " +
        "the price for those dates and guests: total, breakdown and whether the dates are available.",
      inputSchema: {
        id: z.string().trim().regex(LISTING_ID, "the number in airbnb.com/rooms/<number>, or that link").describe("The listing's number, or its airbnb.com/rooms/ link."),
        check_in: day.optional().describe("YYYY-MM-DD; with check_out, brings the cancellation policy and the price for these dates."),
        check_out: day.optional().describe("YYYY-MM-DD, after check_in."),
        ...guestCounts,
        currency,
      },
      outputSchema: LISTING_OUTPUT,
    },
    handled(
      (a): Promise<OutputOf<typeof LISTING_OUTPUT>> =>
        listing(deps, {
          id: a.id,
          checkIn: a.check_in,
          checkOut: a.check_out,
          adults: a.adults,
          children: a.children,
          infants: a.infants,
          pets: a.pets,
          currency: a.currency,
        }),
    ),
  );
};

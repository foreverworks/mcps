import { z } from "zod";

/**
 * What each tool answers, as MCP output schemas (packages/mcp-kit,
 * serve/guard.ts fails a result that does not match). Amounts are exact
 * decimal text with Airbnb's own display text beside them, never numbers.
 */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const price = z.strictObject({
  amount: z.string().regex(/^-?\d+(\.\d+)?$/).describe("Exact decimal text in the search's currency"),
  text: z.string().describe("Airbnb's own display text"),
});
const guests = z.strictObject({ adults: z.number().int(), children: z.number().int(), infants: z.number().int(), pets: z.number().int() });

export const HEALTH_OUTPUT = z.strictObject({
  ok: z.literal(true),
  base_url: z.string(),
  user_agent: z.string(),
  robots: z.strictObject({
    search_allowed: z.boolean(),
    search_rule: z.string().optional(),
    listing_allowed: z.boolean(),
    ignored_by_operator: z.boolean(),
  }),
  search_enabled: z.boolean().describe("Whether search will run: robots.txt allows it, or the operator set AIRBNB_IGNORE_ROBOTS=accept"),
  listing: z.strictObject({
    id: z.string(),
    title: z.string().optional(),
    house_rules: z.number().int(),
    amenities: z.number().int(),
    cancellation_policy: z.string().optional().describe("Airbnb's summary for two nights a month ahead: proof the policy query still answers"),
    cached: z.boolean(),
  }),
  warning: z.string().optional(),
});

const breakdown = z.array(z.strictObject({ description: z.string(), price: price.optional() })).describe("Nights x rate, fees, taxes, discounts");

const stay = z.strictObject({
  id: z.string().describe("The number in airbnb.com/rooms/<id>; pass it to listing"),
  url: z.string(),
  title: z.string().optional().describe("Airbnb's line for it: kind and area, 'Apartment in Graça'"),
  name: z.string().optional().describe("The host's name for the listing"),
  price: z.strictObject({
    total: price.optional().describe("For the whole stay when dates were given"),
    original_total: price.optional().describe("Before a discount Airbnb shows"),
    qualifier: z.string().optional(),
    breakdown,
    currency: z.string(),
  }),
  rating: z.number().optional(),
  review_count: z.number().int().optional(),
  coordinates: z.strictObject({ latitude: z.number(), longitude: z.number() }).optional(),
  badges: z.array(z.string()),
  guest_favorite: z.boolean(),
  superhost: z.boolean(),
  rooms: z.array(z.string()).describe("Bedrooms, beds, baths"),
  host_type: z.string().optional(),
  perks: z.array(z.string()).describe("Airbnb's pills: Free cancellation, Pay €0 today"),
});

export const SEARCH_OUTPUT = z.strictObject({
  ok: z.literal(true),
  location: z.string().optional(),
  check_in: isoDate.optional(),
  check_out: isoDate.optional(),
  nights: z.number().int().optional(),
  guests,
  currency: z.string(),
  count: z.number().int(),
  results: z.array(stay),
  next_cursor: z.string().optional().describe("Pass as cursor for the next page"),
  note: z.string(),
  source: z.string(),
  cached: z.boolean(),
});

const ruleGroup = z.strictObject({ group: z.string(), items: z.array(z.strictObject({ rule: z.string(), detail: z.string().optional() })) });

export const LISTING_OUTPUT = z.strictObject({
  ok: z.literal(true),
  id: z.string(),
  title: z.string().optional(),
  summary: z.string().optional().describe("'Entire rental unit in Lisbon, Portugal'"),
  property_type: z.string().optional(),
  space_type: z.string().optional(),
  capacity: z.number().int().optional(),
  overview: z.array(z.string()).describe("Guests, bedrooms, beds, baths"),
  rating: z.number().optional(),
  review_count: z.number().int().optional(),
  category_ratings: z.array(z.strictObject({ category: z.string(), rating: z.number() })),
  guest_favorite: z.boolean(),
  host: z
    .strictObject({
      name: z.string().optional(),
      superhost: z.boolean(),
      verified: z.boolean(),
      years_hosting: z.number().int().optional(),
      review_count: z.number().int().optional(),
      rating: z.number().optional(),
      response_rate: z.string().optional(),
      response_time: z.string().optional(),
      business: z.boolean(),
    })
    .optional(),
  location: z.strictObject({
    area: z.string().optional(),
    country_code: z.string().optional(),
    latitude: z.number().optional(),
    longitude: z.number().optional(),
    exact: z.boolean().optional().describe("false: Airbnb shows an approximate spot until booking"),
  }),
  description: z.string().optional(),
  highlights: z.array(z.strictObject({ headline: z.string(), detail: z.string().optional() })),
  amenities: z.strictObject({ available: z.array(z.strictObject({ group: z.string(), items: z.array(z.string()) })), not_offered: z.array(z.string()) }),
  house_rules: z.array(ruleGroup),
  safety_and_property: z.array(ruleGroup),
  pets: z.strictObject({ max: z.number().int().optional() }).optional(),
  cancellation_policy: z
    .strictObject({
      summary: z.string().optional().describe("Airbnb's line for these dates: 'Free cancellation before January 3. Cancel before check-in on January 8 for a partial refund.'"),
      milestones: z
        .array(z.strictObject({ refund: z.string().describe("'Full refund', 'Partial refund'"), before: z.string().optional().describe("The deadline in the listing's local time: 'Jan 3, 3:00 PM'"), terms: z.string().optional() }))
        .describe("Each deadline and what cancelling before it gets back"),
      notes: z.array(z.string()),
    })
    .optional()
    .describe("With dates only: the policy for this stay"),
  check_in_out: z.array(z.string()).optional().describe("With dates only: 'Check in after 3:00 PM', 'Check out before 11:00 AM', how to get in"),
  price: z
    .strictObject({
      total: price.optional().describe("For the whole stay, exact to the cent"),
      original_total: price.optional().describe("Before a discount Airbnb shows"),
      qualifier: z.string().optional(),
      breakdown,
      currency: z.string(),
      available: z.boolean().optional().describe("Whether the dates can be booked"),
      unavailable_reason: z.string().optional(),
      instant_book: z.boolean().optional(),
      notes: z.array(z.string()).describe("Airbnb's lines under the breakdown: 'Pay €0 today with no extra fees.'"),
    })
    .optional()
    .describe("With dates only: the price for these dates and guests"),
  note: z.string().optional(),
  check_in: isoDate.optional(),
  check_out: isoDate.optional(),
  nights: z.number().int().optional(),
  guests,
  url: z.string(),
  cached: z.boolean(),
});

/**
 * The parsers against pages served on 2026-12-03, trimmed to the fields read,
 * with the host's name and every text written by the host or about it replaced
 * by invented text. Ids, numbers, coordinates and amenity names are as served.
 * They pin the shape the parsers read; a change on airbnb.com itself shows in
 * the health tool, not here.
 */
import { readFileSync } from "node:fs";

import { asAppError, remedyFor } from "../src/domain/errors.js";
import { graphIdOf, listingIdOf, listingNumberOf } from "../src/domain/ids.js";
import { parseListing } from "../src/domain/listing.js";
import { priceOf } from "../src/domain/money.js";
import { apiKeyOf, pageDataOf, plainText, redirectTargetOf } from "../src/domain/page.js";
import { allows, looksLikeRobots, parseRobots } from "../src/domain/robots.js";
import { parseSearch, ratingOf, searchPath, type SearchQuery } from "../src/domain/search.js";
import { at, list, operation } from "../src/domain/page.js";
import { describe, expect, it } from "vitest";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const HOST = "www.airbnb.com";
const BASE = "https://www.airbnb.com";

const QUERY: SearchQuery = { place: "Lisbon, Portugal", checkIn: "2027-01-08", checkOut: "2027-01-10", adults: 2, children: 0, infants: 0, pets: 0, priceBasis: "total", currency: "EUR" };

const thrown = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return asAppError(error);
  }
  return undefined;
};

describe("search page", () => {
  const page = parseSearch(pageDataOf(fixture("search-lisbon.html"), HOST), QUERY, BASE);

  it("reads each stay as airbnb.com shows it", () => {
    expect(page.results).toHaveLength(3);
    expect(page.location).toBe("Lisbon, Portugal");
    const first = page.results[0];
    expect(first).toMatchObject({
      id: "29990558",
      url: "https://www.airbnb.com/rooms/29990558?check_in=2027-01-08&check_out=2027-01-10&adults=2",
      title: "Apartment in Graça",
      name: "Sunny Top-Floor Flat with Rooftop Balcony",
      rating: 4.92,
      review_count: 742,
      coordinates: { latitude: 38.71785, longitude: -9.12793 },
      badges: ["Guest favorite"],
      guest_favorite: true,
      superhost: false,
      rooms: ["1 bedroom", "2 beds", "1 bath"],
      host_type: "Business host",
      perks: ["Pay €0 today", "Free cancellation"],
    });
    expect(first?.price).toEqual({
      total: { amount: "184.00", text: "€184.00" },
      // The "Total" line's original price, exact to the cent, not the rounded headline (€262).
      original_total: { amount: "261.33", text: "€261.33" },
      qualifier: "total",
      breakdown: [
        { description: "2 nights x €84.00", price: { amount: "168.00", text: "€168.00" } },
        { description: "Taxes", price: { amount: "16.00", text: "€16.00" } },
      ],
      currency: "EUR",
    });
  });

  it("tells a Superhost and a hotel apart", () => {
    expect(page.results[1]).toMatchObject({ id: "31918977", name: "Quiet Flat with a Garden Courtyard", superhost: true, guest_favorite: false, rating: 4.75, review_count: 550 });
    expect(page.results[2]).toMatchObject({ badges: ["Featured hotel"], host_type: undefined, rating: 4.9, review_count: 67 });
  });

  it("answers the next page's cursor, and the one after a given cursor", () => {
    const html = fixture("search-lisbon.html");
    const cursors = list(at(operation(pageDataOf(html, HOST), "StaysSearch"), "presentation", "staysSearch", "results", "paginationInfo", "pageCursors"));
    expect(cursors).toHaveLength(3);
    // The first page has no cursor: its successor is the second entry; page 2's is the third.
    expect(page.nextCursor).toBe(cursors[1]);
    const second = parseSearch(pageDataOf(html, HOST), { ...QUERY, cursor: page.nextCursor }, BASE);
    expect(second.nextCursor).toBe(cursors[2]);
  });

  it("falls back to the cursor Airbnb names when the list has no successor, or does not know ours", () => {
    const html = fixture("search-lisbon.html");
    const data = pageDataOf(html, HOST);
    const results = at(operation(data, "StaysSearch"), "presentation", "staysSearch", "results") as { paginationInfo: { pageCursors: string[]; nextPageCursor?: string } };
    const last = results.paginationInfo.pageCursors.at(-1);
    results.paginationInfo.nextPageCursor = "named-next";
    expect(parseSearch(data, { ...QUERY, cursor: last }, BASE).nextCursor).toBe("named-next");
    expect(parseSearch(data, { ...QUERY, cursor: "not-listed" }, BASE).nextCursor).toBe("named-next");
  });

  it("builds the address Airbnb's own search uses", () => {
    expect(searchPath(QUERY)).toBe("/s/Lisbon--Portugal/homes?refinement_paths%5B%5D=%2Fhomes&checkin=2027-01-08&checkout=2027-01-10&adults=2&currency=EUR&locale=en");
    const full = searchPath({ ...QUERY, place: undefined, box: { north: 38.8, east: -9.1, south: 38.7, west: -9.2 }, children: 1, pets: 1, priceMax: 200, priceBasis: "nightly", roomType: "entire_home" });
    expect(full.startsWith("/s/homes?")).toBe(true);
    expect(new URLSearchParams(full.split("?")[1])).toEqual(
      new URLSearchParams(
        "refinement_paths[]=/homes&checkin=2027-01-08&checkout=2027-01-10&adults=2&children=1&pets=1&price_filter_input_type=0&price_max=200&room_types[]=Entire home/apt&ne_lat=38.8&ne_lng=-9.1&sw_lat=38.7&sw_lng=-9.2&search_by_map=true&currency=EUR&locale=en",
      ),
    );
  });

  it("refuses a place that is not a place name, before any address is built", () => {
    for (const place of ["", "   ", ".", "..", "...", "Lisbon/..", "../x", "a/./b"]) {
      expect(thrown(() => searchPath({ ...QUERY, place }))?.kind, place).toBe("input");
    }
    expect(searchPath({ ...QUERY, place: "St. John's, Newfoundland" })).toMatch(/^\/s\/St\.-John's--Newfoundland\/homes\?/);
  });

  it("fails as drift when the results are not where they were", () => {
    const moved = fixture("search-lisbon.html").replace('"searchResults"', '"stays"');
    expect(thrown(() => parseSearch(pageDataOf(moved, HOST), QUERY, BASE))?.kind).toBe("drift");
  });

  it("reads Airbnb's rating label", () => {
    expect(ratingOf("4.92 out of 5 average rating,  742 reviews")).toEqual({ rating: 4.92, reviews: 742 });
    expect(ratingOf("5.0 out of 5 average rating, 1,204 reviews")).toEqual({ rating: 5, reviews: 1204 });
    expect(ratingOf("New place to stay")).toEqual({ rating: undefined, reviews: undefined });
  });
});

describe("listing page", () => {
  const listing = parseListing(pageDataOf(fixture("listing-29990558.html"), HOST), "29990558");

  it("reads the house rules the section list leaves empty", () => {
    expect(listing.house_rules).toEqual([
      {
        group: "Standard house rules",
        items: [
          { rule: "Up to 4 overnight guests", detail: undefined },
          { rule: "No pets", detail: undefined },
          { rule: "No smoking", detail: "Including vaping and e-cigarettes" },
          { rule: "Quiet hours", detail: "10:00 PM - 9:00 AM" },
          { rule: "No parties or events", detail: undefined },
          { rule: "Commercial photography allowed", detail: "Including commercial filming" },
        ],
      },
      {
        group: "Additional rules from the host",
        items: [{ rule: "During the stay", detail: expect.stringContaining("keep noise down between 22:00 and 09:00") }],
      },
    ]);
    expect(listing.safety_and_property).toEqual([
      { group: "Safety devices", items: [{ rule: "Carbon monoxide alarm installed", detail: undefined }, { rule: "Smoke alarm installed", detail: undefined }] },
      { group: "Property info", items: [{ rule: "Must climb stairs", detail: undefined }] },
    ]);
  });

  it("reads the rest of what a guest sees", () => {
    expect(listing).toMatchObject({
      id: "29990558",
      title: "Sunny Top-Floor Flat with Rooftop Balcony",
      summary: "Entire rental unit in Lisbon, Portugal",
      property_type: "APARTMENT",
      space_type: "ENTIRE_HOME",
      capacity: 4,
      overview: ["4 guests", "1 bedroom", "2 beds", "1 bath"],
      rating: 4.92,
      review_count: 742,
      guest_favorite: true,
      host: { name: "Mira", superhost: true, verified: true, years_hosting: 10, business: true, response_rate: "Response rate: 100%" },
      location: { area: "Lisbon, Portugal", country_code: "PT", latitude: 38.71785, longitude: -9.12793 },
      pets: { max: 5 },
    });
    expect(listing.category_ratings).toContainEqual({ category: "cleanliness", rating: 4.93 });
    expect(listing.highlights[0]).toEqual({ headline: "Top 5% of homes", detail: "This home is highly ranked based on ratings, reviews, and reliability." });
    expect(listing.description).toMatch(/^This bright flat on the top floor of an old building/);
    expect(listing.description).not.toMatch(/<br|<b>/);
    expect(listing.description).toContain("\n\nThe space\n");
    expect(listing.highlights.map((h) => h.headline)).toContain("Hosted by Mira");
  });

  it("splits amenities into available and not offered", () => {
    const all = listing.amenities.available.flatMap((g) => g.items);
    expect(all).toContain("Wifi");
    expect(all).toContain("Kitchen");
    expect(listing.amenities.available[0]).toEqual({ group: "Scenic views", items: ["City skyline view", "River view"] });
    expect(listing.amenities.not_offered.length).toBeGreaterThan(0);
    expect(all).not.toEqual(expect.arrayContaining([...listing.amenities.not_offered]));
  });

  it("reads the web client key the page carries, and none when it carries none", () => {
    expect(apiKeyOf(fixture("listing-29990558.html"))).toBe("testkey0123456789abcdefghij");
    expect(apiKeyOf(fixture("search-lisbon.html"))).toBeUndefined();
    expect(apiKeyOf('{"api_config":{"key":"short"}}')).toBeUndefined();
  });

  it("is not_found when the page carries no listing", () => {
    const gone = fixture("listing-29990558.html").replace(/"node":\{.*\}\}\]\]\}<\/script>/s, '"node":null}}]]}</script>');
    expect(thrown(() => parseListing(pageDataOf(gone, HOST), "29990558"))?.kind).toBe("not_found");
  });
});

describe("pages that are not pages", () => {
  it("names the country domain of Airbnb's handoff stub", () => {
    const error = thrown(() => pageDataOf(fixture("country-handoff.html"), HOST));
    expect(error).toMatchObject({ kind: "redirected", target: "https://www.airbnb.co.uk" });
    expect(redirectTargetOf('<a href="https://www.airbnb.com/x">', HOST)).toBeUndefined();
  });

  it("fails a page without data as drift, not as a redirect", () => {
    expect(thrown(() => pageDataOf(`<html><body>${"x".repeat(30_000)}</body></html>`, HOST))?.kind).toBe("drift");
    expect(thrown(() => pageDataOf('<script id="data-deferred-state-0">{not json</script>', HOST))?.kind).toBe("drift");
  });

  it("turns description HTML into text", () => {
    expect(plainText("One<br /><br /><b>The space</b><br />Two &amp; three")).toBe("One\n\nThe space\nTwo & three");
    // An entity is read once, and one that names no character stays.
    expect(plainText("write &amp;lt;b&amp;gt; &lt;3 &#39;a&#x27; caf&#233;&nbsp;bar &#9999999; &bogus;")).toBe("write &lt;b&gt; <3 'a' café bar &#9999999; &bogus;");
  });
});

describe("robots.txt", () => {
  const robots = parseRobots(fixture("robots.txt"), "mcp-airbnb");

  it("tells a robots file from a body that is not one", () => {
    expect(looksLikeRobots(fixture("robots.txt"))).toBe(true);
    expect(looksLikeRobots("USER-AGENT: *\nDISALLOW: /x")).toBe(true);
    expect(looksLikeRobots(fixture("country-handoff.html"))).toBe(false);
    expect(looksLikeRobots("<html><body>Disallow: /</body></html>")).toBe(false);
    expect(looksLikeRobots("")).toBe(false);
    expect(looksLikeRobots("Sitemap: https://www.airbnb.com/sitemap.xml")).toBe(false);
  });

  it("disallows search pages and allows a listing, as Airbnb's file says", () => {
    expect(allows(robots, searchPath(QUERY))).toEqual({ allowed: false, rule: "Disallow: /s/*/*" });
    expect(allows(robots, "/s/homes?adults=2").allowed).toBe(false);
    expect(allows(robots, "/rooms/29990558?check_in=2027-01-08&check_out=2027-01-10&adults=2&currency=EUR&locale=en")).toEqual({ allowed: true, rule: undefined });
    expect(allows(robots, "/rooms/29990558/house-rules").allowed).toBe(false);
    expect(allows(robots, "/rooms/1?viralityEntryPoint=1").allowed).toBe(false);
  });

  it("uses our own group when there is one, and the longest rule wins", () => {
    const ours = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: mcp-airbnb\nDisallow: /s/\nAllow: /s/ok$\n", "mcp-airbnb");
    expect(allows(ours, "/rooms/1").allowed).toBe(true);
    expect(allows(ours, "/s/x").allowed).toBe(false);
    expect(allows(ours, "/s/ok").allowed).toBe(true);
    expect(allows(ours, "/s/ok/more").allowed).toBe(false);
    expect(allows(parseRobots("User-agent: *\nDisallow:\n", "x"), "/anything").allowed).toBe(true);
  });
});

describe("ids and prices", () => {
  it("decodes and encodes listing ids", () => {
    expect(listingIdOf("RGVtYW5kU3RheUxpc3Rpbmc6Mjk5OTA1NTg=")).toBe("29990558");
    expect(graphIdOf("29990558")).toBe("RGVtYW5kU3RheUxpc3Rpbmc6Mjk5OTA1NTg=");
    expect(listingIdOf("bm90IGFuIGlk")).toBeUndefined();
    expect(listingNumberOf("https://www.airbnb.co.uk/rooms/12345?adults=2")).toBe("12345");
    expect(listingNumberOf(" 987 ")).toBe("987");
  });

  it("keeps amounts as exact text", () => {
    expect(priceOf("€1,184.50 total")).toEqual({ amount: "1184.50", text: "€1,184.50 total" });
    expect(priceOf("$96")).toEqual({ amount: "96", text: "$96" });
    expect(priceOf("RON 12,345")).toEqual({ amount: "12345", text: "RON 12,345" });
    expect(priceOf("Free")).toBeUndefined();
  });

  it("keeps a minus or parentheses as a negative amount", () => {
    expect(priceOf("-€10.00")).toEqual({ amount: "-10.00", text: "-€10.00" });
    expect(priceOf("−$1,250")).toEqual({ amount: "-1250", text: "−$1,250" });
    expect(priceOf("€-10")).toEqual({ amount: "-10", text: "€-10" });
    expect(priceOf("RON -5.50")).toEqual({ amount: "-5.50", text: "RON -5.50" });
    expect(priceOf("(€10.00)")).toEqual({ amount: "-10.00", text: "(€10.00)" });
    expect(priceOf("-10 EUR")).toEqual({ amount: "-10", text: "-10 EUR" });
    expect(priceOf("€0.00")).toEqual({ amount: "0.00", text: "€0.00" });
    expect(priceOf("-€0.00")).toEqual({ amount: "0.00", text: "-€0.00" });
    expect(priceOf("Total - €10.00")).toEqual({ amount: "10.00", text: "Total - €10.00" });
  });

  it("reads currencies Airbnb shows as a word", () => {
    expect(priceOf("2 nights x lei 378.50")).toEqual({ amount: "378.50", text: "2 nights x lei 378.50" });
    expect(priceOf("lei 761")).toEqual({ amount: "761", text: "lei 761" });
    expect(priceOf("1,250 lei")).toEqual({ amount: "1250", text: "1,250 lei" });
    expect(priceOf("kr 1,200")).toEqual({ amount: "1200", text: "kr 1,200" });
    expect(priceOf("3 nights x 480 kr")).toEqual({ amount: "480", text: "3 nights x 480 kr" });
    expect(priceOf("zł 310.00")).toEqual({ amount: "310.00", text: "zł 310.00" });
    expect(priceOf("2,400 Kč")).toEqual({ amount: "2400", text: "2,400 Kč" });
    expect(priceOf("Ft 45,000")).toEqual({ amount: "45000", text: "Ft 45,000" });
    expect(priceOf("лв 180")).toEqual({ amount: "180", text: "лв 180" });
    expect(priceOf("CHF 220")).toEqual({ amount: "220", text: "CHF 220" });
  });

  it("reads a word currency across a no-break space and with a minus", () => {
    expect(priceOf("lei\u00A0378.50")).toEqual({ amount: "378.50", text: "lei\u00A0378.50" });
    expect(priceOf("lei\u202F761")).toEqual({ amount: "761", text: "lei\u202F761" });
    expect(priceOf("1,250\u00A0lei")).toEqual({ amount: "1250", text: "1,250\u00A0lei" });
    expect(priceOf("-lei 20.00")).toEqual({ amount: "-20.00", text: "-lei 20.00" });
    expect(priceOf("lei -20.00")).toEqual({ amount: "-20.00", text: "lei -20.00" });
    expect(priceOf("(lei 20.00)")).toEqual({ amount: "-20.00", text: "(lei 20.00)" });
    expect(priceOf("€\u202F96")).toEqual({ amount: "96", text: "€\u202F96" });
  });

  it("does not mistake a word next to a number for a currency", () => {
    expect(priceOf("2 nights")).toBeUndefined();
    expect(priceOf("2 nights x 3 guests")).toBeUndefined();
    expect(priceOf("5 x 4")).toBeUndefined();
    expect(priceOf("12 krabs")).toBeUndefined();
    expect(priceOf("3 ft pool")).toBeUndefined();
    expect(priceOf("2 leisure rooms")).toBeUndefined();
  });

  it("finds no price in a number that has no currency next to it", () => {
    expect(priceOf("5 nights")).toBeUndefined();
    expect(priceOf("4.92 out of 5")).toBeUndefined();
    expect(priceOf("")).toBeUndefined();
    expect(priceOf(undefined)).toBeUndefined();
    expect(priceOf("2 nights x €84.00")).toEqual({ amount: "84.00", text: "2 nights x €84.00" });
    expect(priceOf("USD 96")).toEqual({ amount: "96", text: "USD 96" });
    expect(priceOf("CA$96")).toEqual({ amount: "96", text: "CA$96" });
  });
});

describe("remedies", () => {
  it("names the country domain only when Airbnb named one", () => {
    const named = remedyFor({ kind: "redirected", target: "https://www.airbnb.de", message: "m" });
    expect(named).toMatch(/AIRBNB_BASE_URL to https:\/\/www\.airbnb\.de/);
    const unnamed = remedyFor({ kind: "redirected", target: undefined, message: "m" });
    expect(unnamed).not.toMatch(/AIRBNB_BASE_URL/);
    expect(unnamed).toMatch(/did not say which/);
  });
});

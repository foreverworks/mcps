/**
 * Live smoke test: drives the built server as a real MCP client would,
 * against airbnb.com. Reads only, and few: robots.txt, one listing page and
 * its two queries (cancellation policy, price), and
 * one search page only with SMOKE_SEARCH=1. Without that, search is called only
 * when it is disabled, to check that it refuses without fetching a page. Run
 * it rarely.
 *
 *   npm run build -w @foreverworks/mcp-airbnb
 *   npx tsx scripts/smoke.ts
 *   SMOKE_SEARCH=1 AIRBNB_IGNORE_ROBOTS=accept npx tsx scripts/smoke.ts
 *   MCP_URL=http://127.0.0.1:<port>/mcp MCP_TOKEN_FILE=<token file> npx tsx scripts/smoke.ts
 *
 * health; listing 29990558 a month ahead for two nights (house rules,
 * amenities, a rating, the cancellation policy and the price must come back); search refused unless the server
 * runs with AIRBNB_IGNORE_ROBOTS=accept, and with SMOKE_SEARCH=1 one search in
 * Lisbon.
 */
import { connectSmoke, toolJson } from "@foreverworks/mcp-kit";

const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`  ${ok ? "ok" : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

const dayAhead = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

const main = async (): Promise<void> => {
  const client = await connectSmoke({ name: "smoke" });
  const call = async (name: string, args: Record<string, unknown> = {}) => toolJson(await client.callTool({ name, arguments: args }));
  const stay = { check_in: dayAhead(35), check_out: dayAhead(37), adults: 2 };

  const health = await call("health");
  console.log("health:", JSON.stringify(health));
  check(health.ok === true, "Airbnb answers and a listing page parses");

  const listing = await call("listing", { id: "29990558", ...stay });
  console.log("listing:", JSON.stringify({ title: listing.title, rating: listing.rating, reviews: listing.review_count, rules: listing.house_rules, amenities: listing.amenities, error: listing.error }));
  console.log("dates:", JSON.stringify({ check_in: stay.check_in, check_out: stay.check_out, adults: stay.adults }));
  console.log("cancellation_policy:", JSON.stringify(listing.cancellation_policy));
  console.log("price:", JSON.stringify(listing.price));
  check(listing.ok === true && listing.house_rules?.length > 0, "listing has house rules");
  check(listing.amenities?.available?.length > 0, "listing has amenities");
  check(typeof listing.rating === "number" && typeof listing.review_count === "number", "listing has a rating and a review count");
  check(typeof listing.cancellation_policy?.summary === "string", "listing has the cancellation policy for the dates");
  check(typeof listing.price?.total?.amount === "string", "listing has the total price for the dates");

  if (health.search_enabled !== true) {
    // Refused before any page is fetched: only robots.txt, already read, is asked.
    const refused = await call("search", { place: "Lisbon, Portugal", ...stay });
    check(refused.error?.kind === "robots", "search refuses without the operator's opt-in");
  } else if (process.env["SMOKE_SEARCH"] === "1") {
    const search = await call("search", { place: "Lisbon, Portugal", ...stay });
    console.log("search:", JSON.stringify({ count: search.count, first: search.results?.[0], error: search.error }));
    check(search.ok === true && search.count > 0, "search returns stays");
    check(typeof search.results?.[0]?.price?.total?.amount === "string", "the first stay has a total price");
  } else console.log("  (search enabled; SMOKE_SEARCH=1 runs one)");

  await client.close();
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  console.log("\nsmoke: every check passed");
};

main().catch((error: unknown) => {
  console.error("smoke failed:", error);
  process.exit(1);
});

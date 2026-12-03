/**
 * The server as a client sees it, through the kit's guard, against a fake
 * airbnb.com that answers the saved pages in test/fixtures. No network.
 */
import { readFileSync } from "node:fs";

import { checkPolicy, connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";
import { describe, expect, it } from "vitest";

import { buildDeps, DEFAULT_MIN_INTERVAL_MS } from "../src/composition.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

/** 2026-12-03 12:00 UTC. */
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

type Route = { readonly status?: number; readonly body: string; readonly type?: string };

/** airbnb.com: robots.txt, the saved search and listing pages; `routes` overrides by path. */
const fakeAirbnb = (asked: string[], routes: Readonly<Record<string, Route | readonly Route[]>> = {}, onRequest: () => void = () => undefined): typeof globalThis.fetch => {
  const served = new Map<string, number>();
  return (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    onRequest();
    const url = new URL(String(input));
    asked.push(`${url.host}${url.pathname}`);
    const ua = new Headers(init?.headers).get("user-agent") ?? "";
    if (!ua.startsWith("mcp-airbnb/")) return new Response("no user agent", { status: 400 });
    const override = routes[url.pathname];
    if (override !== undefined) {
      const n = served.get(url.pathname) ?? 0;
      served.set(url.pathname, n + 1);
      const route = Array.isArray(override) ? (override[Math.min(n, override.length - 1)] as Route) : (override as Route);
      return new Response(route.body, { status: route.status ?? 200, headers: { "content-type": route.type ?? "text/html" } });
    }
    if (url.pathname === "/robots.txt") return new Response(fixture("robots.txt"), { headers: { "content-type": "text/plain" } });
    if (url.pathname.startsWith("/s/")) return new Response(fixture("search-lisbon.html"), { headers: { "content-type": "text/html" } });
    if (url.pathname === "/rooms/29990558") return new Response(fixture("listing-29990558.html"), { headers: { "content-type": "text/html" } });
    return new Response("<html><body>Not found</body></html>", { status: 404, headers: { "content-type": "text/html" } });
  }) as typeof globalThis.fetch;
};

/** `latencyMs`: how long each answer takes on the test's clock. */
const connected = async (env: NodeJS.ProcessEnv = {}, routes: Readonly<Record<string, Route | readonly Route[]>> = {}, latencyMs = 0) => {
  const clock = { t: NOW };
  const asked: string[] = [];
  const slept: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    slept.push(ms);
    clock.t += ms;
  };
  const deps = buildDeps(env, { fetch: fakeAirbnb(asked, routes, () => void (clock.t += latencyMs)), now: () => clock.t, sleep, version: "0.1.0" });
  const server = new McpServer({ name: "airbnb", version: "test" });
  registerAll(guard(server, { service: "airbnb", policy: POLICY, log: () => undefined }), deps);
  const client = await connectInMemory(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(result.content[0]?.text ?? "{}");
  };
  return { call, client, asked, slept, clock };
};

const STAY = { check_in: "2027-01-08", check_out: "2027-01-10", adults: 2 };

describe("search", () => {
  it("refuses by default, since robots.txt disallows search pages, and fetches nothing but robots.txt", async () => {
    const s = await connected();
    const r = await s.call("search", { place: "Lisbon, Portugal", ...STAY });
    expect(r.error).toMatchObject({ kind: "robots", path: "/s/Lisbon--Portugal/homes" });
    expect(r.error.message).toMatch(/robots\.txt disallows search pages/);
    expect(r.error.message).toMatch(/11\.1/);
    expect(r.remedy ?? r.error.remedy).toMatch(/AIRBNB_IGNORE_ROBOTS=accept/);
    expect(s.asked).toEqual(["www.airbnb.com/robots.txt"]);
  });

  it("runs once the operator accepts the risk", async () => {
    const s = await connected({ AIRBNB_IGNORE_ROBOTS: "accept", AIRBNB_CURRENCY: "eur" });
    const r = await s.call("search", { place: "Lisbon, Portugal", ...STAY });
    expect(r).toMatchObject({ ok: true, location: "Lisbon, Portugal", nights: 2, currency: "EUR", count: 3, cached: false });
    expect(r.results[0]).toMatchObject({ id: "29990558", rating: 4.92, review_count: 742, price: { total: { amount: "184.00" } } });
    expect(r.next_cursor).toEqual(expect.any(String));
    expect(s.asked).toEqual(["www.airbnb.com/s/Lisbon--Portugal/homes"]);
  });

  it("checks its arguments before fetching anything", async () => {
    const s = await connected({ AIRBNB_IGNORE_ROBOTS: "accept" });
    expect((await s.call("search", { ...STAY })).error.kind).toBe("input");
    expect((await s.call("search", { place: "Lisbon", check_in: "2027-01-08" })).error.kind).toBe("input");
    expect((await s.call("search", { place: "Lisbon", check_in: "2027-01-10", check_out: "2027-01-08" })).error.kind).toBe("input");
    expect((await s.call("search", { place: "Lisbon", check_in: "2025-01-10", check_out: "2025-01-12" })).error.kind).toBe("input");
    expect((await s.call("search", { place: "Lisbon", price_min: 300, price_max: 100 })).error.kind).toBe("input");
    expect((await s.call("search", { place: ".." })).error.kind).toBe("input");
    expect((await s.call("search", { place: "Lisbon/../x" })).error.kind).toBe("input");
    expect(s.asked).toEqual([]);
  });

  it("refuses a date that is not on the calendar, and a stay further ahead than Airbnb sells", async () => {
    const s = await connected({ AIRBNB_IGNORE_ROBOTS: "accept" });
    // The tool's own schema refuses a date that is not on the calendar, before the server reads it.
    const impossible = (await s.client.callTool({ name: "search", arguments: { place: "Lisbon", check_in: "2027-02-30", check_out: "2027-03-02" } })) as { isError?: boolean; content: { text: string }[] };
    expect(impossible.isError).toBe(true);
    expect(impossible.content[0]?.text).toMatch(/calendar date, YYYY-MM-DD/);
    // 500 days after the test's clock (2026-12-03) is 2028-04-16.
    const far = await s.call("search", { place: "Lisbon", check_in: "2028-04-17", check_out: "2028-04-19" });
    expect(far.error).toMatchObject({ kind: "input", message: expect.stringMatching(/further ahead/) });
    expect((await s.call("listing", { id: "29990558", check_in: "2028-06-01", check_out: "2028-06-03" })).error.kind).toBe("input");
    expect((await s.call("search", { place: "Lisbon", check_in: "2028-04-16", check_out: "2028-04-18" })).ok).toBe(true);
    expect(s.asked).toEqual(["www.airbnb.com/s/Lisbon/homes"]);
  });
});

describe("listing", () => {
  it("answers house rules, amenities and the link for the dates", async () => {
    const s = await connected();
    const r = await s.call("listing", { id: "https://www.airbnb.com/rooms/29990558?source=x", ...STAY });
    expect(r).toMatchObject({ ok: true, id: "29990558", rating: 4.92, review_count: 742, nights: 2, url: "https://www.airbnb.com/rooms/29990558?check_in=2027-01-08&check_out=2027-01-10&adults=2" });
    expect(r.house_rules[0].items).toContainEqual({ rule: "Quiet hours", detail: "10:00 PM - 9:00 AM" });
    expect(r.amenities.available.length).toBeGreaterThan(3);
    expect(s.asked).toEqual(["www.airbnb.com/robots.txt", "www.airbnb.com/rooms/29990558"]);
  });

  it("keeps a page it read, and spaces requests to Airbnb", async () => {
    const s = await connected({ AIRBNB_MIN_INTERVAL_MS: "5000" });
    await s.call("listing", { id: "29990558", ...STAY });
    await s.call("listing", { id: "29990558", ...STAY });
    expect(s.asked.filter((a) => a.includes("/rooms/"))).toHaveLength(1);
    await s.call("listing", { id: "29990558", ...STAY, adults: 3 });
    expect(s.asked.filter((a) => a.includes("/rooms/"))).toHaveLength(2);
    // robots.txt, then the first page 5 s later, then the second 5 s after that.
    expect(s.slept).toEqual([5000, 5000]);
  });

  it("is not_found for a listing Airbnb does not have", async () => {
    const s = await connected();
    expect((await s.call("listing", { id: "1" })).error.kind).toBe("not_found");
  });

  it("says plainly when Airbnb hands this network to a country domain", async () => {
    const s = await connected({}, { "/rooms/29990558": { body: fixture("country-handoff.html") } });
    const r = await s.call("listing", { id: "29990558" });
    expect(r.error).toMatchObject({ kind: "redirected", target: "https://www.airbnb.co.uk" });
    expect(JSON.stringify(r)).toMatch(/AIRBNB_BASE_URL/);
  });

  it("does not keep a page that is not the page: the next call asks Airbnb again", async () => {
    const stub = await connected({}, { "/rooms/29990558": [{ body: fixture("country-handoff.html") }, { body: fixture("listing-29990558.html") }] });
    expect((await stub.call("listing", { id: "29990558" })).error.kind).toBe("redirected");
    expect((await stub.call("listing", { id: "29990558" })).ok).toBe(true);
    expect(stub.asked.filter((a) => a.includes("/rooms/"))).toHaveLength(2);
    // The good page, once read, is kept as before.
    expect((await stub.call("listing", { id: "29990558" })).cached).toBe(true);
    expect(stub.asked.filter((a) => a.includes("/rooms/"))).toHaveLength(2);

    const empty = await connected({}, { "/rooms/29990558": [{ body: `<html><body>${"x".repeat(30_000)}</body></html>` }, { body: fixture("listing-29990558.html") }] });
    expect((await empty.call("listing", { id: "29990558" })).error.kind).toBe("drift");
    expect((await empty.call("listing", { id: "29990558" })).ok).toBe(true);
  });

  it("backs off ten intervals after Airbnb blocks us, for whoever asks next", async () => {
    const s = await connected({ AIRBNB_MIN_INTERVAL_MS: "1000" }, { "/rooms/29990558": { status: 429, body: "slow down" } });
    expect((await s.call("listing", { id: "29990558" })).error.kind).toBe("blocked");
    const before = s.slept.length;
    expect((await s.call("listing", { id: "29990558", adults: 3 })).error.kind).toBe("blocked");
    expect(s.slept[before]).toBe(10_000);
  });

  it("spaces requests from when the last one settled, not from when it began", async () => {
    const s = await connected({ AIRBNB_MIN_INTERVAL_MS: "2000" }, {}, 700);
    await s.call("listing", { id: "29990558" });
    // robots.txt answered after 700 ms; the page waits the full 2000 ms after that, not 1300.
    expect(s.slept).toEqual([2000]);
    await s.call("listing", { id: "29990558", adults: 3 });
    expect(s.slept).toEqual([2000, 2000]);
  });

  it("retries a 503 and reports a 429 that does not stop as Airbnb slowing us down", async () => {
    const ok = await connected({}, { "/rooms/29990558": [{ status: 503, body: "busy" }, { body: fixture("listing-29990558.html") }] });
    expect((await ok.call("listing", { id: "29990558" })).ok).toBe(true);
    const limited = await connected({}, { "/rooms/29990558": { status: 429, body: "slow down" } });
    expect((await limited.call("listing", { id: "29990558" })).error.kind).toBe("blocked");
    const refused = await connected({}, { "/rooms/29990558": { status: 403, body: "no" } });
    expect((await refused.call("listing", { id: "29990558" })).error.kind).toBe("blocked");
  });

  it("asks the country domain the operator names", async () => {
    const s = await connected({ AIRBNB_BASE_URL: "https://www.airbnb.de/" });
    await s.call("listing", { id: "29990558" });
    expect(s.asked).toEqual(["www.airbnb.de/robots.txt", "www.airbnb.de/rooms/29990558"]);
  });
});

describe("robots.txt that is not a robots file", () => {
  it("fails as the country redirect for the handoff stub, and asks again next time", async () => {
    const s = await connected({}, { "/robots.txt": [{ body: fixture("country-handoff.html") }, { body: fixture("robots.txt"), type: "text/plain" }] });
    const first = await s.call("listing", { id: "29990558" });
    expect(first.error).toMatchObject({ kind: "redirected", target: "https://www.airbnb.co.uk" });
    expect(s.asked).toEqual(["www.airbnb.com/robots.txt"]);
    expect((await s.call("listing", { id: "29990558" })).ok).toBe(true);
    expect(s.asked.filter((a) => a.endsWith("/robots.txt"))).toHaveLength(2);
    // Search stays refused under the real file: the stub never made it allow everything.
    expect((await s.call("search", { place: "Lisbon" })).error.kind).toBe("robots");
  });

  it("fails as drift for any other body, and keeps nothing", async () => {
    const s = await connected({}, { "/robots.txt": [{ body: "<html><body>Please wait while we check your browser</body></html>" }, { body: "", type: "text/plain" }, { body: fixture("robots.txt"), type: "text/plain" }] });
    const html = await s.call("listing", { id: "29990558" });
    expect(html.error).toMatchObject({ kind: "drift", message: expect.stringMatching(/robots\.txt is not a robots file/) });
    expect((await s.call("health")).error.kind).toBe("drift");
    expect((await s.call("health")).ok).toBe(true);
  });

  it("reads a missing robots.txt as no rules, once, as RFC 9309 says", async () => {
    const s = await connected({}, { "/robots.txt": { status: 404, body: "not found" } });
    const r = await s.call("search", { place: "Lisbon, Portugal", ...STAY });
    expect(r).toMatchObject({ ok: true, count: 3 });
    expect((await s.call("listing", { id: "29990558" })).ok).toBe(true);
    expect(s.asked.filter((a) => a.endsWith("/robots.txt"))).toHaveLength(1);
    expect(await s.call("health")).toMatchObject({ robots: { search_allowed: true, listing_allowed: true }, search_enabled: true });
  });
});

describe("health", () => {
  it("says what robots.txt allows and that a listing page parses", async () => {
    const s = await connected();
    expect(await s.call("health")).toMatchObject({
      ok: true,
      base_url: "https://www.airbnb.com",
      user_agent: "mcp-airbnb/0.1.0 (+https://github.com/foreverworks/mcps; read-only trip planning)",
      robots: { search_allowed: false, search_rule: "Disallow: /s/*/*", listing_allowed: true, ignored_by_operator: false },
      search_enabled: false,
      listing: { id: "29990558", house_rules: 7, cached: false },
    });
  });

  it("fails when the listing page is not in the shape the parser reads", async () => {
    const moved = fixture("listing-29990558.html").replace("StaysPdpSections:", "StaysPdpSectionsV2:");
    const s = await connected({}, { "/rooms/29990558": { body: moved } });
    expect((await s.call("health")).error.kind).toBe("drift");
  });
});

describe("configuration", () => {
  it("refuses values it cannot use, naming the variable", () => {
    expect(() => buildDeps({ AIRBNB_IGNORE_ROBOTS: "1" })).toThrow(/AIRBNB_IGNORE_ROBOTS/);
    expect(() => buildDeps({ AIRBNB_BASE_URL: "https://example.com" })).toThrow(/AIRBNB_BASE_URL/);
    expect(() => buildDeps({ AIRBNB_BASE_URL: "http://www.airbnb.com" })).toThrow(/AIRBNB_BASE_URL/);
    expect(() => buildDeps({ AIRBNB_CURRENCY: "euro" })).toThrow(/AIRBNB_CURRENCY/);
    expect(() => buildDeps({ AIRBNB_MIN_INTERVAL_MS: "10" })).toThrow(/AIRBNB_MIN_INTERVAL_MS/);
    expect(buildDeps({}).settings).toMatchObject({ baseUrl: "https://www.airbnb.com", currency: "USD", ignoreRobots: false });
    expect(DEFAULT_MIN_INTERVAL_MS).toBeGreaterThanOrEqual(1000);
  });
});

describe("the tool surface", () => {
  it("lists the same tools, arguments and descriptions as the snapshot, every one classified", async () => {
    const s = await connected();
    const { tools } = await s.client.listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("./tools.snapshot.json");
    expect(() => checkPolicy("airbnb", (server) => registerAll(server, buildDeps({})), POLICY)).not.toThrow();
  });
});

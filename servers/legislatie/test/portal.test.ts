/**
 * The portal client (src/infra/portal.ts) against a scripted fetch and a clock
 * that only the test moves: what it sends, what it retries, when it takes a new
 * token, and how far apart it keeps its requests.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { asAppError } from "../src/domain/errors.js";
import { makePortal, TOKEN_KEPT_MS, userAgent } from "../src/infra/portal.js";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

type Sent = { readonly at: number; readonly url: string; readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body: string };
type Reply = { readonly status?: number; readonly body?: string; readonly headers?: Readonly<Record<string, string>> } | Error;

/** A portal that answers from `reply` and records what it was sent, on a clock that sleep moves. */
const harness = (reply: (sent: Sent, n: number) => Reply, options: { readonly base?: string; readonly headers?: Readonly<Record<string, string>> } = {}) => {
  let clock = 1_000_000;
  const sent: Sent[] = [];
  const slept: number[] = [];
  const fetchStub = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const record: Sent = {
      at: clock,
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: typeof init?.body === "string" ? init.body : "",
    };
    sent.push(record);
    const answer = reply(record, sent.length - 1);
    if (answer instanceof Error) throw answer;
    return new Response(answer.body ?? "", { status: answer.status ?? 200, headers: answer.headers ?? {} });
  }) as typeof fetch;
  const portal = makePortal(() => clock, {
    ...options,
    fetch: fetchStub,
    version: "9.9.9",
    random: () => 0,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
  });
  return { portal, sent, slept, now: () => clock, advance: (ms: number) => void (clock += ms) };
};

const isToken = (s: Sent): boolean => s.headers["soapaction"]?.includes("GetToken") === true;
const isSearch = (s: Sent): boolean => s.headers["soapaction"]?.includes("Search") === true;
const soapOk = (s: Sent): Reply => (isToken(s) ? { body: fixture("token.xml") } : { body: fixture("search-227-2015.xml") });
const tokenFault: Reply = { status: 500, body: fixture("fault-token.xml") };
const kindOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (thrown) {
    return asAppError(thrown);
  }
  return undefined;
};

describe("search", () => {
  it("gets a token, then searches with it, naming itself honestly", async () => {
    const h = harness(soapOk);
    const acts = await h.portal.search({ number: "227", year: 2015, page: 0 });
    expect(acts).toHaveLength(10);
    expect(h.sent).toHaveLength(2);
    const [token, search] = h.sent;
    expect(token?.method).toBe("POST");
    expect(token?.url).toBe("https://legislatie.just.ro/apiws/FreeWebService.svc/SOAP");
    expect(token?.headers["soapaction"]).toBe('"http://tempuri.org/IFreeWebService/GetToken"');
    expect(token?.headers["content-type"]).toBe("text/xml; charset=utf-8");
    expect(search?.headers["soapaction"]).toBe('"http://tempuri.org/IFreeWebService/Search"');
    expect(search?.body).toContain("<tokenKey>FIXTURETOKEN0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ</tokenKey>");
    expect(search?.body).toContain("<a:SearchAn>2015</a:SearchAn><a:SearchNumar>227</a:SearchNumar>");
    for (const s of h.sent) expect(s.headers["user-agent"]).toBe("mcps-legislatie/9.9.9 (+https://github.com/foreverworks/mcps)");
  });

  it("counts pages from 0 and sends the portal's own 1-based number, so page 0 and page 1 are different pages", async () => {
    // The portal answers NumarPagina 0 and 1 with the same first ten acts (measured 2026-12-11, number 905); 2 is the second page.
    const h = harness((s) => {
      if (isToken(s)) return { body: fixture("token.xml") };
      const asked = Number(/<a:NumarPagina>(\d+)<\/a:NumarPagina>/.exec(s.body)?.[1]);
      return { body: fixture(asked <= 1 ? "search-227-2015.xml" : "search-codul-civil.xml") };
    });
    const first = await h.portal.search({ number: "905", page: 0 });
    const second = await h.portal.search({ number: "905", page: 1 });
    expect(first[0]?.docId).not.toBe(second[0]?.docId);
    const pages = h.sent.filter(isSearch).map((s) => /<a:NumarPagina>(\d+)<\/a:NumarPagina>/.exec(s.body)?.[1]);
    expect(pages).toEqual(["1", "2"]);
  });

  it("names itself after the package when no version is given", () => {
    expect(userAgent("0.1.0")).toBe("mcps-legislatie/0.1.0 (+https://github.com/foreverworks/mcps)");
  });

  it("reuses the token for the next search, and takes a new one once it may have expired", async () => {
    const h = harness(soapOk);
    await h.portal.search({ title: "a", page: 0 });
    h.advance(TOKEN_KEPT_MS - 5_000);
    await h.portal.search({ title: "b", page: 0 });
    expect(h.sent.filter(isToken)).toHaveLength(1);
    h.advance(10_000);
    await h.portal.search({ title: "c", page: 0 });
    expect(h.sent.filter(isToken)).toHaveLength(2);
    expect(h.sent.filter(isSearch)).toHaveLength(3);
  });

  it("shares one token request between searches that start together", async () => {
    const h = harness(soapOk);
    await Promise.all([h.portal.search({ title: "a", page: 0 }), h.portal.search({ title: "b", page: 0 })]);
    expect(h.sent.filter(isToken)).toHaveLength(1);
    expect(h.sent.filter(isSearch)).toHaveLength(2);
  });

  it("takes a new token and searches again when the portal refuses the one it holds, without retrying the refusal", async () => {
    let searches = 0;
    const h = harness((s) => {
      if (isToken(s)) return { body: fixture("token.xml") };
      searches += 1;
      return searches === 1 ? tokenFault : { body: fixture("search-empty.xml") };
    });
    expect(await h.portal.search({ title: "a", page: 0 })).toEqual([]);
    expect(h.sent.filter(isToken)).toHaveLength(2);
    expect(h.sent.filter(isSearch)).toHaveLength(2);
    expect(h.slept.filter((ms) => ms !== 1000)).toEqual([]);
  });

  it("gives up with an api failure when a token it just took is refused too", async () => {
    const h = harness((s) => (isToken(s) ? { body: fixture("token.xml") } : tokenFault));
    expect(await kindOf(() => h.portal.search({ title: "a", page: 0 }))).toEqual({ kind: "api", status: 500, message: expect.stringContaining("refused a token") });
    expect(h.sent.filter(isSearch)).toHaveLength(2);
  });

  it("retries a 500 and answers once the portal does", async () => {
    let failures = 2;
    const h = harness((s) => {
      if (isToken(s)) return { body: fixture("token.xml") };
      if (failures > 0) {
        failures -= 1;
        return { status: 500, body: "<html><title>Error</title></html>" };
      }
      return { body: fixture("search-empty.xml") };
    });
    expect(await h.portal.search({ title: "a", page: 0 })).toEqual([]);
    expect(h.sent.filter(isSearch)).toHaveLength(3);
    // The kit's backoff, jitter pinned: 1 s then 2 s, each also waited out by the throttle.
    expect(h.slept).toContain(1000);
    expect(h.slept).toContain(2000);
  });

  it("retries a 429 for as long as Retry-After says", async () => {
    let limited = true;
    const h = harness((s) => {
      if (isToken(s)) return { body: fixture("token.xml") };
      if (limited) {
        limited = false;
        return { status: 429, headers: { "retry-after": "7" } };
      }
      return { body: fixture("search-empty.xml") };
    });
    await h.portal.search({ title: "a", page: 0 });
    expect(h.slept).toContain(7000);
  });

  it("reports a portal that keeps failing as an api failure with its status and fault", async () => {
    const h = harness((s) => (isToken(s) ? { body: fixture("token.xml") } : { status: 500, body: fixture("fault-token.xml").replace(/TOKEN INVALID SAU EXPIRAT! REGENERATI TOKEN/g, "Eroare interna") }));
    const failure = await kindOf(() => h.portal.search({ title: "a", page: 0 }));
    expect(failure).toEqual({ kind: "api", status: 500, message: expect.stringContaining("Eroare interna") });
    expect(h.sent.filter(isSearch)).toHaveLength(5);
  });

  it("reports no connection as api status 0", async () => {
    const h = harness(() => new Error("connect ECONNREFUSED"));
    expect(await kindOf(() => h.portal.search({ title: "a", page: 0 }))).toEqual({ kind: "api", status: 0, message: expect.stringContaining("ECONNREFUSED") });
  });

  it("says a 403 is a network the portal refuses", async () => {
    const h = harness(() => ({ status: 403, body: "Forbidden" }));
    expect(await kindOf(() => h.portal.search({ title: "a", page: 0 }))).toEqual({ kind: "api", status: 403, message: expect.stringContaining("refuses some networks") });
    expect(h.sent).toHaveLength(1);
  });

  it("reports a 404 on the service address as an api failure, not a missing act", async () => {
    const h = harness(() => ({ status: 404, body: "no" }));
    expect(await kindOf(() => h.portal.search({ title: "a", page: 0 }))).toMatchObject({ kind: "api", status: 404 });
  });

  it("reports an HTML page in place of a SOAP answer as drift", async () => {
    const h = harness((s) => (isToken(s) ? { body: fixture("token.xml") } : { body: "<html><title>Mentenanță</title></html>" }));
    expect(await kindOf(() => h.portal.search({ title: "a", page: 0 }))).toMatchObject({ kind: "drift" });
  });
});

describe("throttle", () => {
  it("starts no two requests less than a second apart, retries included", async () => {
    let failures = 1;
    const h = harness((s) => {
      if (isToken(s)) return { body: fixture("token.xml") };
      if (failures > 0) {
        failures -= 1;
        return { status: 503 };
      }
      return { body: fixture("search-empty.xml") };
    });
    await h.portal.search({ title: "a", page: 0 });
    await h.portal.page(171282);
    await h.portal.page(170007);
    expect(h.sent).toHaveLength(5);
    const gaps = h.sent.slice(1).map((s, i) => s.at - (h.sent[i]?.at ?? 0));
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(1000);
  });

  it("queues requests that arrive together, one second apart", async () => {
    const h = harness((s) => (s.url.includes("DetaliiDocument") ? { body: "<html></html>" } : soapOk(s)));
    await Promise.all([h.portal.page(1), h.portal.page(2), h.portal.page(3)]);
    expect(h.sent.map((s) => s.at - h.sent[0]!.at)).toEqual([0, 1000, 2000]);
  });
});

describe("page", () => {
  it("returns the html, the id and when it was fetched", async () => {
    const h = harness(() => ({ body: "<html><title>COD FISCAL</title></html>" }));
    const page = await h.portal.page(171282);
    expect(page).toEqual({ docId: 171282, html: "<html><title>COD FISCAL</title></html>", fetchedAt: h.now() });
    expect(h.sent[0]?.url).toBe("https://legislatie.just.ro/Public/DetaliiDocument/171282");
    expect(h.sent[0]?.method).toBe("GET");
    expect(h.sent[0]?.headers["user-agent"]).toBe("mcps-legislatie/9.9.9 (+https://github.com/foreverworks/mcps)");
  });

  it("retries a 500 on a page, then gives the page", async () => {
    let failures = 2;
    const h = harness(() => {
      if (failures > 0) {
        failures -= 1;
        return { status: 500, body: "<html><title>Error</title></html>" };
      }
      return { body: "<html>page</html>" };
    });
    expect((await h.portal.page(5)).html).toBe("<html>page</html>");
    expect(h.sent).toHaveLength(3);
  });

  it("takes a 404 as an act that does not exist", async () => {
    const h = harness(() => ({ status: 404, body: "no" }));
    expect(await kindOf(() => h.portal.page(5))).toMatchObject({ kind: "not_found" });
  });

  it("takes a 500 that outlasts every retry as an unknown id when the SOAP service answers", async () => {
    const h = harness((s) => (isToken(s) ? { body: fixture("token.xml") } : { status: 500, body: "<html><title>Error</title></html>" }));
    expect(await kindOf(() => h.portal.page(99999999))).toEqual({ kind: "not_found", message: expect.stringContaining("no document 99999999") });
    expect(h.sent.filter((s) => s.url.includes("DetaliiDocument"))).toHaveLength(4);
    expect(h.sent.filter(isToken)).toHaveLength(1);
  });

  it("takes it as a failing portal when the SOAP service fails too", async () => {
    const h = harness(() => ({ status: 500, body: "<html><title>Error</title></html>" }));
    expect(await kindOf(() => h.portal.page(5))).toMatchObject({ kind: "api", status: 500 });
  });

  it("reports no connection on a page as api status 0", async () => {
    const h = harness(() => new Error("fetch failed"));
    expect(await kindOf(() => h.portal.page(5))).toMatchObject({ kind: "api", status: 0 });
  });

  it("gives a 7 MB page whole", async () => {
    const html = `<html>${"Articolul 1. ".repeat(600_000)}</html>`;
    const h = harness(() => ({ body: html }));
    expect((await h.portal.page(171282)).html.length).toBe(html.length);
  });
});

describe("ping", () => {
  it("asks for a token, a new one each time", async () => {
    const h = harness(soapOk);
    await h.portal.ping();
    await h.portal.ping();
    expect(h.sent.filter(isToken)).toHaveLength(2);
  });

  it("fails when the service does", async () => {
    const h = harness(() => ({ status: 503 }));
    expect(await kindOf(() => h.portal.ping())).toMatchObject({ kind: "api", status: 503 });
  });
});

describe("an egress proxy in front of the portal", () => {
  it("sends every request to the proxy's base with the portal's paths, and the proxy's token beside the User-Agent", async () => {
    const h = harness((sent) => (sent.url.includes("/apiws/") ? { body: fixture("token.xml") } : { body: "<html><body>page</body></html>" }), {
      base: "https://proxy.example.org/legis",
      headers: { authorization: "Bearer t0ken" },
    });
    await h.portal.page(171282);
    expect(h.sent[0]?.url).toBe("https://proxy.example.org/legis/Public/DetaliiDocument/171282");
    expect(h.sent[0]?.headers).toMatchObject({ authorization: "Bearer t0ken", "user-agent": userAgent("9.9.9") });
  });
});


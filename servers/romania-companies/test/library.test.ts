/**
 * The library entry point: a client built from options alone, over a state
 * directory it builds itself from the cut fixtures through a stubbed fetch, and
 * the VAT lookup that needs no state at all. Every company is made up (see
 * server.test.ts); nothing here reaches a network.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { inProcess } from "../src/infra/build/child.js";
import { asAppError, type CompaniesOptions, lookupVat, makeCompaniesClient, makeVatLookup, remedyFor } from "../src/library.js";
import { CKAN_MF, CKAN_ONRC, FILE_OF, FIXTURES, NOW } from "./harness.js";

const dirs: string[] = [];
const freshDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "romania-companies-library-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const rawVat = (cui: number) => ({
  date_generale: { cui, denumire: "EXAMPLE TRADING SRL", nrRegCom: "J40/1/2010", cod_CAEN: "6201", stare_inregistrare: "INREGISTRAT din data 01.03.2015", statusRO_e_Factura: true },
  inregistrare_scop_Tva: { scpTVA: true, perioade_TVA: [{ data_inceput_ScpTVA: "01.03.2015", data_sfarsit_ScpTVA: "", mesaj_ScpTVA: "platitor TVA" }] },
  inregistrare_RTVAI: { statusTvaIncasare: false },
  stare_inactiv: { statusInactivi: false },
  inregistrare_SplitTVA: { statusSplitTVA: false },
});

/** One stubbed network: data.gov.ro's catalogue and files from the fixtures, and an ANAF that knows one company. */
const network = () => {
  const asked: { url: string; body?: unknown }[] = [];
  /** Every request of any kind. */
  const all: string[] = [];
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    all.push(url.href);
    if (url.origin === "https://webservicesp.anaf.ro") {
      if (url.pathname === "/api/PlatitorTvaRest/v9/tva") {
        const body = JSON.parse(String(init?.body ?? "[]")) as { cui: number; data: string }[];
        asked.push({ url: url.pathname, body });
        const answer = { found: body.filter((b) => b.cui === 30000002).map((b) => rawVat(b.cui)), notFound: body.filter((b) => b.cui !== 30000002).map((b) => b.cui) };
        // As ANAF does: when it knows none of the codes asked, the answer is HTTP 404 with the same body.
        return Response.json(answer, { status: answer.found.length === 0 ? 404 : 200 });
      }
      return new Response("{}", { status: 200 });
    }
    if (url.origin === "https://data.gov.ro" && url.pathname === "/api/3/action/package_search") {
      const fq = url.searchParams.get("fq") ?? "";
      return new Response(fq.includes("organization:onrc") ? CKAN_ONRC : CKAN_MF, { headers: { "content-type": "application/json" } });
    }
    const file = FILE_OF[url.href];
    if (file !== undefined) return new Response(readFileSync(new URL(file, FIXTURES)));
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, asked, all };
};

const clientOptions = (stateDir: string, net: ReturnType<typeof network>, extra: Partial<CompaniesOptions> = {}): CompaniesOptions => ({
  stateDir,
  now: () => NOW,
  fetch: net.fetch,
  runBuild: inProcess,
  anaf: { sleep: async () => undefined },
  refresh: false,
  ...extra,
});

const failure = async (run: () => unknown) => {
  try {
    await run();
  } catch (thrown) {
    const error = asAppError(thrown);
    if (error !== undefined) return error;
    throw thrown;
  }
  throw new Error("did not throw");
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the VAT lookup on its own", () => {
  it("asks ANAF for the codes on the day and says when it read the answer, with no state directory", async () => {
    const net = network();
    const answer = await lookupVat(["RO30000002", 32601971, "30000002"], "2026-12-01", { now: () => NOW, fetch: net.fetch, anaf: { sleep: async () => undefined } });
    expect(answer.day).toBe("2026-12-01");
    expect(answer.fetchedAt).toBe(NOW);
    expect(answer.found).toHaveLength(1);
    expect(answer.found[0]).toMatchObject({ cui: 30000002, name: "EXAMPLE TRADING SRL", vatPayer: true, eFactura: true });
    expect(answer.notFound).toEqual([32601971]);
    // Duplicates are asked once, and the day travels as ANAF wants it.
    expect(net.asked).toEqual([{ url: "/api/PlatitorTvaRest/v9/tva", body: [{ cui: 30000002, data: "2026-12-01" }, { cui: 32601971, data: "2026-12-01" }] }]);
  });

  const vatAt = (fetch: typeof globalThis.fetch) => lookupVat(["30000010", "30000029"], "2026-12-01", { now: () => NOW, fetch, anaf: { sleep: async () => undefined } });
  const answering = (status: number, body: string, type: string) => (async () => new Response(body, { status, headers: { "content-type": type } })) as unknown as typeof globalThis.fetch;

  it("reads ANAF's 404 for a code it does not know as an answer: no record", async () => {
    const net = network();
    const answer = await lookupVat([30000010], "2026-12-01", { now: () => NOW, fetch: net.fetch, anaf: { sleep: async () => undefined } });
    expect(answer).toEqual({ day: "2026-12-01", fetchedAt: NOW, found: [], notFound: [30000010] });
  });

  it("reads the 404 for several unknown codes the same way, and keeps their order", async () => {
    const net = network();
    const answer = await vatAt(net.fetch);
    expect(answer.found).toEqual([]);
    expect(answer.notFound).toEqual([30000010, 30000029]);
  });

  it("keeps the found records and the unknown codes of a 200 that holds both", async () => {
    const net = network();
    const answer = await lookupVat([30000002, 30000010], "2026-12-01", { now: () => NOW, fetch: net.fetch, anaf: { sleep: async () => undefined } });
    expect(answer.found.map((r) => r.cui)).toEqual([30000002]);
    expect(answer.notFound).toEqual([30000010]);
  });

  it("still fails on a 404 that is an HTML page", async () => {
    await expect(vatAt(answering(404, "<html><body>Not Found</body></html>", "text/html"))).rejects.toMatchObject({ error: { kind: "api", service: "ANAF", status: 404 } });
  });

  it("still fails on a 404 that is JSON of another shape", async () => {
    for (const body of ['{"message":"not found"}', '{"found":[],"notFound":[]}', '{"found":[{"date_generale":{}}],"notFound":[30000010]}', '{"found":[],"notFound":["x"]}', "[]", "null"]) {
      await expect(vatAt(answering(404, body, "application/json"))).rejects.toMatchObject({ error: { kind: "api", service: "ANAF", status: 404 } });
    }
  });

  it("still fails on a 404 with no body", async () => {
    await expect(vatAt(answering(404, "", "application/json"))).rejects.toMatchObject({ error: { kind: "api", status: 404 } });
  });

  it("takes the time from the clock it is given, at the moment the answer arrives", async () => {
    const net = network();
    let t = 1_000;
    const lookup = makeVatLookup({
      now: () => t,
      fetch: (async (...args: Parameters<typeof globalThis.fetch>) => {
        t = 5_000;
        return net.fetch(...args);
      }) as typeof globalThis.fetch,
      anaf: { sleep: async () => undefined },
    });
    expect((await lookup([30000002], "2026-12-01")).fetchedAt).toBe(5_000);
  });

  it("refuses a code with a wrong control digit and a day that is not a date, before asking anyone", async () => {
    const net = network();
    const options = { fetch: net.fetch };
    await expect(lookupVat(["30000003"], "2026-12-01", options)).rejects.toMatchObject({ error: { kind: "input" } });
    await expect(lookupVat([30000002], "1 December", options)).rejects.toMatchObject({ error: { kind: "input" } });
    expect(net.asked).toEqual([]);
  });
});

describe("a client", () => {
  it("builds the data from its options alone and answers over it, reading nothing from the environment", async () => {
    const elsewhere = join(freshDir(), "not-used");
    vi.stubEnv("ROMANIA_COMPANIES_STATE_DIR", elsewhere);
    const net = network();
    const dir = freshDir();
    const client = makeCompaniesClient(clientOptions(dir, net));
    expect((await client.health()).register.loaded).toBe(false);
    expect(existsSync(join(dir, "onrc.sqlite"))).toBe(false);

    await client.refreshNow();
    expect(existsSync(join(dir, "onrc.sqlite"))).toBe(true);
    expect(existsSync(elsewhere)).toBe(false);

    const health = await client.health();
    expect(health.register).toMatchObject({ loaded: true, snapshot: "2026-11-04", catalogue_checked_at: "2026-12-10T10:00:00.000Z" });
    expect(health.financial_statements).toMatchObject({ loaded: true, years: "2012 to 2025" });

    const byCui = await client.company("RO32601971", { live: false });
    expect(byCui).toMatchObject({ name: "PIXEL MEDIA SRL", cui: 32601971, registration: "J1997023578405" });
    const byRegistration = await client.company("J40/23578/1997", { live: false });
    expect(byRegistration.name).toBe("PIXEL MEDIA SRL");

    const search = await client.searchCompanies({ name: "pixel media", limit: 5 });
    expect(search.companies.map((c) => c.name)).toContain("PIXEL MEDIA SRL");
    expect((await client.findPerson({ name: "sablonescu mirela" })).people[0]).toMatchObject({ role: "administrator", company: { cui: 32601971 } });
    expect((await client.findCaen("6210")).classes.map((c) => c.code)).toContain("6210");

    const statements = await client.financials(32601971, { live: false });
    expect(statements.years.map((y) => y.year)).toEqual([2012, 2013, 2014, 2015, 2023, 2024, 2025]);

    client.stop();
  });

  it("reads VAT live on the day asked, defaulting to today in Bucharest, with the time of the read", async () => {
    const net = network();
    const client = makeCompaniesClient(clientOptions(freshDir(), net));
    const today = await client.vatStatus(["30000002"]);
    expect(today).toMatchObject({ day: "2026-12-10", fetchedAt: NOW, notFound: [] });
    expect(today.found[0]?.vatPayer).toBe(true);
    const earlier = await client.vatStatus(["30000002"], { date: "2026-01-05" });
    expect(earlier.day).toBe("2026-01-05");
    expect(net.asked.map((a) => (a.body as { data: string }[])[0]?.data)).toEqual(["2026-12-10", "2026-01-05"]);
    // Without the register built, a live read of a company the stubbed ANAF does not know has nothing to answer with.
    const live = await client.company("32601971").catch((thrown: unknown) => asAppError(thrown));
    expect(live).toMatchObject({ kind: "not_ready" });
    client.stop();
  });

  it("keeps two clients with different state directories apart", async () => {
    const net = network();
    const built = makeCompaniesClient(clientOptions(freshDir(), net));
    const empty = makeCompaniesClient(clientOptions(freshDir(), net));
    await built.refreshNow();

    expect((await built.health()).register.loaded).toBe(true);
    expect((await empty.health()).register.loaded).toBe(false);
    expect((await built.searchCompanies({ name: "pixel" })).companies.length).toBeGreaterThan(0);
    const error = await failure(() => empty.searchCompanies({ name: "pixel" }));
    expect(error.kind).toBe("not_ready");
    expect(remedyFor(error)).not.toBe("");

    built.stop();
    // Stopping one leaves the other answering.
    expect((await empty.health()).register.loaded).toBe(false);
    empty.stop();
  });

  it("starts and stops its schedule only when told", async () => {
    const net = network();
    const dir = freshDir();
    const client = makeCompaniesClient(clientOptions(dir, net));
    client.start();
    await client.refreshNow();
    expect((await client.health()).register.loaded).toBe(true);
    const before = net.all.length;
    client.stop();
    // A stopped client looks at nothing more.
    client.start();
    await client.refreshNow();
    expect(net.all.length).toBe(before);
  });

  it("refuses what it cannot work with, naming the option", async () => {
    const net = network();
    expect((await failure(() => makeCompaniesClient({ stateDir: " " }))).message).toContain("stateDir");
    const client = makeCompaniesClient(clientOptions(freshDir(), net));
    expect((await failure(() => client.searchCompanies({ name: "pixel", limit: 0 }))).kind).toBe("input");
    expect((await failure(() => client.searchCompanies({ name: "pixel", limit: 101 }))).message).toContain("limit");
    client.stop();
  });
});

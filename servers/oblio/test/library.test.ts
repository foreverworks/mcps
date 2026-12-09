/**
 * The library entry: one process, two Oblio accounts with different
 * credentials, each reading its own clients, products, series and invoices
 * through an injected fetch against a mock of the API. Nothing here reaches a
 * file, an environment variable or the network.
 */
import { mkdtempSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { asAppError, makeOblio, type OblioOptions } from "../src/library.js";
import { json, listedRow } from "./helpers.js";

const BASE = "https://oblio.test/api";

/** Two accounts, each with its own company, data and secret. */
const ACCOUNTS = {
  "first@example.test": {
    secret: "first-secret",
    cif: "RO92345672",
    client: { cif: "RO87654329", name: "First Client SRL", vatPayer: "1" },
    product: { name: "Consulting", price: "100.00", vatPercentage: 21, vatIncluded: false },
    series: { type: "Factura", name: "FCT", start: "0001", next: "0043", default: true },
    invoice: { id: "500100", seriesName: "FCT", number: "0042", total: "1210.0000" },
  },
  "second@example.test": {
    secret: "second-secret",
    cif: "RO19283745",
    client: { cif: "RO11223344", name: "Second Client SRL", vatPayer: "1" },
    product: { name: "Hosting", price: "50.00", vatPercentage: 21, vatIncluded: true },
    series: { type: "Factura", name: "INV", start: "0001", next: "0007", default: true },
    invoice: { id: "700200", seriesName: "INV", number: "0006", total: "605.0000" },
  },
} as const;

type Seen = { readonly url: string; readonly authorization: string | null; readonly body: string | undefined };

/** A mock of Oblio: one token per account, and every read answered from the account the token belongs to. */
const mockOblio = () => {
  const seen: Seen[] = [];
  const minted: string[] = [];
  const owner = new Map<string, keyof typeof ACCOUNTS>();

  const fetchMock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : undefined;
    seen.push({ url: url.toString(), authorization: headers.get("authorization"), body });

    if (url.pathname === "/api/authorize/token") {
      const form = new URLSearchParams(body);
      const id = form.get("client_id") as keyof typeof ACCOUNTS;
      const account = ACCOUNTS[id];
      if (account === undefined || form.get("client_secret") !== account.secret)
        return json({ error: "invalid_client", error_description: "bad credentials" }, 401);
      const token = `token-${minted.length + 1}`;
      minted.push(id);
      owner.set(token, id);
      return json({ access_token: token, expires_in: "3600", token_type: "Bearer" });
    }

    const token = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const id = owner.get(token);
    if (id === undefined) return json({ status: 401, statusMessage: "Unauthorized" }, 401);
    const account = ACCOUNTS[id];
    // Oblio answers for the company a request names; a company the account does not own is refused.
    if (url.searchParams.get("cif") !== account.cif) return json({ status: 400, statusMessage: "Firma nu exista" }, 400);

    const data = ((): unknown => {
      switch (url.pathname) {
        case "/api/nomenclature/clients":
          return [account.client];
        case "/api/nomenclature/products":
          return [account.product];
        case "/api/nomenclature/series":
          return [account.series];
        case "/api/docs/invoice/list":
          return [listedRow(account.invoice)];
        default:
          return undefined;
      }
    })();
    return data === undefined
      ? json({ status: 404, statusMessage: "Not found" }, 404)
      : json({ status: 200, statusMessage: "Success", data });
  };
  return { fetchMock, seen, minted };
};

/** A clock whose sleeps return at once, so no test waits for the throttle. */
const instantClock = (): NonNullable<OblioOptions["clock"]> => {
  const state = { t: 0 };
  return {
    now: () => state.t,
    sleep: async (ms) => {
      state.t += ms;
    },
  };
};

const clientFor = (id: keyof typeof ACCOUNTS, mock: ReturnType<typeof mockOblio>, over: OblioOptions = {}) =>
  makeOblio(
    { clientId: id, clientSecret: ACCOUNTS[id].secret },
    { apiBase: BASE, fetch: mock.fetchMock, clock: instantClock(), sleep: async () => undefined, ...over },
  );

describe("the library entry", () => {
  it("lists invoices, clients, products and series for two accounts in one process", async () => {
    const mock = mockOblio();
    const first = clientFor("first@example.test", mock);
    const second = clientFor("second@example.test", mock);
    const filter = { order: "newest" } as const;

    const read = async (oblio: typeof first, cif: string) => ({
      clients: await oblio.listClients({ cif, offset: 0 }),
      products: await oblio.listProducts({ cif, offset: 0 }),
      series: await oblio.listSeries({ cif }),
      invoices: await oblio.listInvoices({ cif, filter, offset: 0, limit: 10 }),
    });

    // Interleaved, so a shared token or a shared cache between the two would show.
    const [a, b] = await Promise.all([
      read(first, ACCOUNTS["first@example.test"].cif),
      read(second, ACCOUNTS["second@example.test"].cif),
    ]);

    expect(a.clients.map((c) => c.name)).toEqual(["First Client SRL"]);
    expect(a.products.map((p) => p.name)).toEqual(["Consulting"]);
    expect(a.series.map((s) => [s.name, s.next])).toEqual([["FCT", "0043"]]);
    expect(a.invoices.map((i) => [i.seriesName, i.number, i.total])).toEqual([["FCT", "0042", "1210.0000"]]);

    expect(b.clients.map((c) => c.name)).toEqual(["Second Client SRL"]);
    expect(b.products.map((p) => p.name)).toEqual(["Hosting"]);
    expect(b.series.map((s) => [s.name, s.next])).toEqual([["INV", "0007"]]);
    expect(b.invoices.map((i) => [i.seriesName, i.number, i.total])).toEqual([["INV", "0006", "605.0000"]]);
  });

  it("mints one token per account, from its own credentials, and keeps it in memory", async () => {
    const mock = mockOblio();
    const first = clientFor("first@example.test", mock);
    const second = clientFor("second@example.test", mock);
    // Where a state directory or a config file would land by default: a home and a working directory of its own.
    const home = mkdtempSync(join(tmpdir(), "oblio-library-home-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_STATE_HOME", join(home, "state"));
    vi.stubEnv("XDG_CONFIG_HOME", join(home, "config"));

    await first.listSeries({ cif: ACCOUNTS["first@example.test"].cif });
    await second.listSeries({ cif: ACCOUNTS["second@example.test"].cif });
    await first.listSeries({ cif: ACCOUNTS["first@example.test"].cif });
    await second.listSeries({ cif: ACCOUNTS["second@example.test"].cif });

    expect(mock.minted.slice().sort()).toEqual(["first@example.test", "second@example.test"]);
    const tokenCalls = mock.seen.filter((s) => s.url === `${BASE}/authorize/token`);
    expect(tokenCalls.map((c) => c.body).sort()).toEqual([
      "grant_type=client_credentials&client_id=first%40example.test&client_secret=first-secret",
      "grant_type=client_credentials&client_id=second%40example.test&client_secret=second-secret",
    ]);
    // Each account's reads carried its own token, never the other's.
    const bearers = mock.seen.filter((s) => s.authorization !== null).map((s) => s.authorization);
    expect(new Set(bearers).size).toBe(2);
    // No state directory or config file appeared where the server would have kept one.
    expect(await readdir(home)).toEqual([]);
    vi.unstubAllEnvs();
  });

  it("mints again once the token has expired", async () => {
    const mock = mockOblio();
    const state = { now: 1_800_000_000 };
    const oblio = clientFor("first@example.test", mock, { nowEpoch: () => state.now });
    const cif = ACCOUNTS["first@example.test"].cif;

    await oblio.listSeries({ cif });
    state.now += 3_600;
    await oblio.listSeries({ cif });

    expect(mock.minted).toEqual(["first@example.test", "first@example.test"]);
  });

  it("derives the token URL from the API base, and takes a trailing slash off it", async () => {
    const mock = mockOblio();
    const oblio = clientFor("first@example.test", mock, { apiBase: `${BASE}/` });
    await oblio.listSeries({ cif: ACCOUNTS["first@example.test"].cif });
    expect(mock.seen[0]?.url).toBe(`${BASE}/authorize/token`);
    expect(mock.seen[1]?.url).toBe(`${BASE}/nomenclature/series?cif=${ACCOUNTS["first@example.test"].cif}`);
  });

  it("fails an account's refused credentials as an auth error, without touching the other account", async () => {
    const mock = mockOblio();
    const wrong = makeOblio(
      { clientId: "first@example.test", clientSecret: "not-the-secret" },
      { apiBase: BASE, fetch: mock.fetchMock, clock: instantClock(), sleep: async () => undefined },
    );
    const fine = clientFor("second@example.test", mock);

    const failure = await wrong.listSeries({ cif: ACCOUNTS["first@example.test"].cif }).then(
      () => undefined,
      (thrown: unknown) => asAppError(thrown),
    );
    expect(failure?.kind).toBe("auth");
    expect(failure?.message).not.toContain("not-the-secret");
    await expect(fine.listSeries({ cif: ACCOUNTS["second@example.test"].cif })).resolves.toHaveLength(1);
  });

  it("refuses an empty credential before any request", () => {
    const mock = mockOblio();
    expect(() => makeOblio({ clientId: " ", clientSecret: "s" }, { fetch: mock.fetchMock })).toThrow();
    expect(() => makeOblio({ clientId: "a@example.test", clientSecret: "" }, { fetch: mock.fetchMock })).toThrow();
    expect(mock.seen).toEqual([]);
  });
});

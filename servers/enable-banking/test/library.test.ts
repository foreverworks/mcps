/**
 * The library entry point (src/library.ts): a client holds one application,
 * nothing is read from the environment or the disk, the redirect is chosen per
 * authorization, and amounts stay exact. The network is a stubbed fetch.
 */
import { generateKeyPairSync } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { makeEnableBankingClient, transaction } from "../src/library.js";
import { ACCOUNTS, SESSION_ID, sessionResponse, UIDS, VALID_UNTIL } from "./fixtures.js";
import { API, json, rejectionOf, routeFetch, sentBody, TEST_KEY_PEM } from "./support.js";

afterEach(() => vi.unstubAllGlobals());

const sleep = async () => undefined;
const NOW = 1_800_000_000;
const APP = { applicationId: "app-id", privateKey: TEST_KEY_PEM };
const client = (over: Partial<typeof APP & { apiBase: string }> = {}) =>
  makeEnableBankingClient({ ...APP, ...over }, { http: { sleep }, now: () => NOW });

const bearerOf = (init: RequestInit | undefined): string => new Headers(init?.headers).get("authorization") ?? "";
const claimsOf = (init: RequestInit | undefined): Record<string, unknown> => {
  const [header, payload] = bearerOf(init).replace(/^Bearer /, "").split(".");
  return { ...JSON.parse(Buffer.from(header ?? "", "base64url").toString()), ...JSON.parse(Buffer.from(payload ?? "", "base64url").toString()) };
};

const row = (over: Record<string, unknown> = {}) => ({
  entry_reference: "ref-1",
  transaction_amount: { amount: "1234.56", currency: "RON" },
  credit_debit_indicator: "DBIT",
  status: "BOOK",
  booking_date: "2026-11-03",
  creditor: { name: "Furnizor SRL" },
  creditor_account: { iban: "RO00SYNT0000000000000001" },
  remittance_information: ["Factura 17", " din 01.11"],
  ...over,
});

describe("a client", () => {
  it("signs each request with its own application and the time it was given", async () => {
    const spy = routeFetch({ "GET /application": () => json({ name: "x", kid: "app-id" }) });
    await client().application();
    const claims = claimsOf(spy.mock.calls[0]?.[1]);
    expect(claims).toMatchObject({ alg: "RS256", kid: "app-id", iss: "enablebanking.com", aud: "api.enablebanking.com", iat: NOW, exp: NOW + 300 });
  });

  it("calls the API base it was built with", async () => {
    const spy = routeFetch({ "GET /application": () => json({ name: "x" }) });
    await client({ apiBase: "http://127.0.0.1:9/eb" }).application().catch(() => undefined);
    expect(String(spy.mock.calls[0]?.[0])).toBe("http://127.0.0.1:9/eb/application");
  });

  it("fails on an unusable key with an auth error, naming the key", async () => {
    routeFetch({});
    const error = await rejectionOf(() => client({ privateKey: "not a key" }).application());
    expect(error?.kind).toBe("auth");
  });

  it("does not share a key between two clients", async () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const spy = routeFetch({ "GET /application": () => json({ name: "x" }) });
    await client().application();
    await makeEnableBankingClient({ applicationId: "other-app", privateKey: other }, { http: { sleep }, now: () => NOW }).application();
    expect(spy.mock.calls.map(([, init]) => claimsOf(init).kid)).toEqual(["app-id", "other-app"]);
  });
});

describe("a consent", () => {
  it("starts with the redirect given for this authorization", async () => {
    const spy = routeFetch({ "POST /auth": () => json({ url: "https://bank.example/consent", authorization_id: "auth-1" }) });
    const started = await client().startAuthorization({
      aspspName: "Example Bank",
      aspspCountry: "RO",
      psuType: "business",
      validUntil: VALID_UNTIL,
      state: "state-1",
      redirectUrl: "https://hub.example/api/connect/callback",
    });
    expect(started).toEqual({ url: "https://bank.example/consent", authorizationId: "auth-1" });
    expect(sentBody(spy)).toEqual({
      access: { valid_until: VALID_UNTIL },
      aspsp: { name: "Example Bank", country: "RO" },
      psu_type: "business",
      redirect_url: "https://hub.example/api/connect/callback",
      state: "state-1",
    });
  });

  it("comes back from the code exchange with its session, its end and its accounts", async () => {
    routeFetch({ "POST /sessions": () => json(sessionResponse()) });
    const consent = await client().authorizeSession("code-1");
    expect(consent.sessionId).toBe(SESSION_ID);
    expect(consent.validUntil).toBe(VALID_UNTIL);
    expect(consent.aspsp).toEqual({ name: "Example Bank", country: "DE" });
    expect(consent.accounts.map((a) => a.uid)).toEqual([...UIDS]);
    expect(consent.accounts[0]?.iban).toBe(ACCOUNTS[0].account_id?.iban);
  });

  it("is never exchanged twice: a 5xx on the code exchange is an unknown outcome", async () => {
    const spy = routeFetch({ "POST /sessions": () => json({ error: "INTERNAL" }, 503) });
    const error = await rejectionOf(() => client().authorizeSession("code-1"));
    expect(error).toMatchObject({ kind: "api", reason: "outcome_unknown" });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("transactions", () => {
  it("walk every page of one account in one call", async () => {
    const pages = [
      { transactions: [row()], continuation_key: "k2" },
      { transactions: [row({ entry_reference: "ref-2" })], continuation_key: null },
    ];
    const spy = routeFetch({ [`GET /accounts/${UIDS[0]}/transactions`]: () => json(pages.shift()) });
    const rows = await client().transactions({ accountUid: UIDS[0], from: "2026-11-01", to: "2026-11-30", status: "BOOK" });
    expect(rows.map((r) => r.entry_reference)).toEqual(["ref-1", "ref-2"]);
    const first = new URL(String(spy.mock.calls[0]?.[0]));
    expect(first.searchParams.get("date_from")).toBe("2026-11-01");
    expect(first.searchParams.get("transaction_status")).toBe("BOOK");
    expect(new URL(String(spy.mock.calls[1]?.[0])).searchParams.get("continuation_key")).toBe("k2");
  });

  it("map with a sign and an exact amount", () => {
    const mapped = transaction(row({ transaction_amount: { amount: "9007199254740993.01", currency: "RON" } }) as never);
    expect(mapped).toMatchObject({ amount: "-9007199254740993.01", direction: "debit", counterpartyName: "Furnizor SRL", remittance: "Factura 17 din 01.11" });
  });

  it("name the bank's daily limit by its reason", async () => {
    const spy = routeFetch({ [`GET /accounts/${UIDS[0]}/transactions`]: () => json({ error: "ASPSP_RATE_LIMIT_EXCEEDED" }, 429) });
    const error = await rejectionOf(() => client().transactions({ accountUid: UIDS[0] }));
    expect(error).toMatchObject({ kind: "api", reason: "ASPSP_RATE_LIMIT_EXCEEDED" });
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("reach the API at its own address by default", async () => {
    const spy = routeFetch({ [`GET /accounts/${UIDS[0]}/transactions`]: () => json({ transactions: [] }) });
    await client().transactions({ accountUid: UIDS[0] });
    expect(String(spy.mock.calls[0]?.[0]).startsWith(`${API}/accounts/`)).toBe(true);
  });
});

describe("attempts", () => {
  const failing = () => routeFetch({ [`GET /accounts/${UIDS[0]}/balances`]: () => json({ error: "INTERNAL" }, 503) });

  it("retry a 5xx four times by default", async () => {
    const spy = failing();
    expect(await rejectionOf(() => client().balances(UIDS[0]))).toBeDefined();
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it("are the caller's to set: with one, a read that fails reaches the bank once", async () => {
    const spy = failing();
    const once = makeEnableBankingClient(APP, { http: { sleep }, now: () => NOW, attempts: 1 });
    expect(await rejectionOf(() => once.balances(UIDS[0]))).toBeDefined();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

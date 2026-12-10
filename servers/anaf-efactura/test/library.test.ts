/**
 * The library entry point (src/library.ts): a client holds one grant, nothing
 * is read from the environment or the disk, and two clients in one process do
 * not share a token. The network is a stubbed fetch.
 */
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { asAppError, authorizationUrl, buildInvoice, type BuildInvoiceInput, exchangeAuthorization, type InvoiceViewReading, makeEfacturaClient, refreshGrant, viewInvoiceXml } from "../src/library.js";
import { ANAF } from "../src/infra/config.js";
import { BUILD_CASES } from "./buildCases.js";
import { ARCHIVE, bundle, DAY, errorOf, json, jwt, NOW, rawCompany, UBL_INVOICE, withFetch } from "./fixtures.js";

afterEach(() => vi.unstubAllGlobals());

const sleep = async () => undefined;
const grant = (token: string) => ({ get: async () => token, force: async () => token });
const APP = { clientId: "client-id", clientSecret: "client-secret" };

const authorizationOf = (init: RequestInit | undefined): string | undefined => new Headers(init?.headers).get("authorization") ?? undefined;

describe("a client's reads", () => {
  it("carry the grant it was built with, and nothing else is read", async () => {
    const spy = withFetch(async () => json({ mesaje: [{ data_creare: "202211011415", cif: "92345672", id_solicitare: "5001", detalii: "x", tip: "FACTURA PRIMITA", id: "3001" }], titlu: "t", serial: "s" }));
    const client = makeEfacturaClient({ tokens: grant("token-a"), http: { sleep }, now: () => NOW });
    const out = await client.listMessages({ cif: "RO92345672", days: 7, test: false });
    expect(String(spy.mock.calls[0]?.[0])).toBe(`${ANAF.fctelProd}/listaMesajeFactura?zile=7&cif=92345672`);
    expect(authorizationOf(spy.mock.calls[0]?.[1])).toBe("Bearer token-a");
    expect(JSON.stringify(out)).toContain("3001");
  });

  it("do not share a token between two clients in one process", async () => {
    const spy = withFetch(async () => json({ mesaje: [], titlu: "t", serial: "s" }));
    const a = makeEfacturaClient({ tokens: grant("token-a"), http: { sleep } });
    const b = makeEfacturaClient({ tokens: grant("token-b"), http: { sleep } });
    await Promise.all([a.listMessages({ cif: "92345672", days: 1, test: true }), b.listMessages({ cif: "92345672", days: 1, test: true })]);
    expect(spy.mock.calls.map(([, init]) => authorizationOf(init)).sort()).toEqual(["Bearer token-a", "Bearer token-b"]);
  });

  it("read a window with its filter and page", async () => {
    const spy = withFetch(async () => json({ mesaje: [], numar_total_inregistrari: 0, numar_total_pagini: 0, index_pagina_curenta: 1 }));
    const client = makeEfacturaClient({ tokens: grant("t"), http: { sleep } });
    await client.listMessagesWindow({ cif: "92345672", startDate: "2026-01-01", endDate: "2026-01-31", page: 1, filter: "p", test: true });
    const url = new URL(String(spy.mock.calls[0]?.[0]));
    expect(url.pathname.endsWith("/listaMesajePaginatieFactura")).toBe(true);
    expect(url.searchParams.get("filtru")).toBe("P");
    expect(url.searchParams.get("pagina")).toBe("1");
  });

  it("download a message's archive checked, with the invoice and the seal inside", async () => {
    withFetch(async () => new Response(new Uint8Array(ARCHIVE), { headers: { "content-type": "application/zip" } }));
    const client = makeEfacturaClient({ tokens: grant("t"), http: { sleep }, now: () => NOW });
    const out = await client.downloadMessage({ messageId: "5001", test: false });
    expect(out.archive.equals(ARCHIVE)).toBe(true);
    expect(out.invoiceXml.toString("utf8")).toContain("<Invoice");
    expect(out.sealXml?.toString("utf8")).toBe("<Signature/>");
    expect(out.entries.map((e) => e.name)).toEqual(["5001.xml", "semnatura_5001.xml"]);
  });

  it("look companies up in the VAT registry with no grant", async () => {
    const spy = withFetch(async () => json({ found: [rawCompany()], notFound: [] }));
    const client = makeEfacturaClient({ tokens: { get: async () => Promise.reject(new Error("no grant is needed")), force: async () => undefined }, http: { sleep } });
    const out = await client.lookupCompanies({ cifs: ["92345672"], date: "2026-09-30" });
    expect(authorizationOf(spy.mock.calls[0]?.[1])).toBeUndefined();
    expect(JSON.stringify(out)).toContain("EXEMPLU DISTRIBUTIE");
  });

  it("answersFor says yes on a listing and carries ANAF's refusal as a tagged error otherwise", async () => {
    const client = makeEfacturaClient({ tokens: grant("t"), http: { sleep } });
    withFetch(async () => json({ mesaje: [], titlu: "t", serial: "s" }));
    expect(await client.answersFor({ cif: "92345672" })).toEqual({ ok: true });
    withFetch(async () => json({ eroare: "no rights" }, 403));
    const no = await client.answersFor({ cif: "92345672" });
    expect(no.ok).toBe(false);
    expect(no.ok === false && no.error.kind).toBe("api");
  });
});

describe("the grant's own calls", () => {
  it("builds the page the certificate holder opens", () => {
    const url = new URL(authorizationUrl(APP, "https://example.test/cb", "st"));
    expect(url.origin + url.pathname).toBe(ANAF.authorize);
    expect(url.searchParams.get("client_id")).toBe("client-id");
    expect(url.searchParams.get("state")).toBe("st");
  });

  it("refreshes without a file: the new pair comes back and the old one is not spent twice", async () => {
    const spy = withFetch(async () =>
      json({ access_token: jwt({ exp: NOW + 90 * DAY, serial: "s" }), refresh_token: "new-refresh", token_type: "Bearer", expires_in: 90 * DAY }),
    );
    const next = await refreshGrant({ app: APP, bundle: bundle(), http: { sleep }, now: () => NOW });
    expect(next.refreshToken).toBe("new-refresh");
    expect(String(spy.mock.calls[0]?.[0])).toBe(ANAF.token);
    expect(String(spy.mock.calls[0]?.[1]?.body)).toContain("refresh_token=old-refresh");
  });

  it("does not spend a refresh token past its expiry", async () => {
    const spy = withFetch(async () => json({}));
    const error = await errorOf(() => refreshGrant({ app: APP, bundle: bundle({ refreshTokenExpEpoch: NOW - 1 }), now: () => NOW }));
    expect(error).toMatchObject({ kind: "auth", code: "refresh_expired", permanent: true });
    expect(spy).not.toHaveBeenCalled();
  });

  it("exchanges the address the browser landed on, once", async () => {
    const spy = withFetch(async () => json({ access_token: jwt({ exp: NOW + 90 * DAY }), refresh_token: "r1", expires_in: 90 * DAY }));
    const first = await exchangeAuthorization({ app: APP, redirectUri: "https://example.test/cb", address: "https://example.test/cb?code=abc&state=st", http: { sleep }, now: () => NOW });
    expect(first.refreshToken).toBe("r1");
    expect(String(spy.mock.calls[0]?.[1]?.body)).toContain("code=abc");
    const missing = await errorOf(() => exchangeAuthorization({ app: APP, redirectUri: "x", address: "https://example.test/cb?state=st" }));
    expect(missing).toMatchObject({ kind: "auth", code: "no_code" });
  });
});

describe("the invoice reader", () => {
  it("reads a UBL invoice through the library export, every value as written", () => {
    const reading: InvoiceViewReading = viewInvoiceXml(UBL_INVOICE);
    expect(reading.kind).toBe("view");
    if (reading.kind !== "view") return;
    expect(reading.view).toMatchObject({ document: "invoice", number: "EX-0042", issueDate: "2026-09-28", currency: "RON" });
    expect(reading.view.seller).toMatchObject({ name: "Exemplu SRL", vatId: "RO92345672" });
    expect(reading.view.buyer).toEqual({ name: "ACME & Sons SRL", tradingName: "Acme Trading", legalId: "87654329" });
  });

  it("says why a document is not an invoice it can read", () => {
    expect(viewInvoiceXml("<Order/>")).toMatchObject({ kind: "unreadable", why: expect.stringContaining("Order") });
  });
});

describe("the invoice builder", () => {
  const refused = (run: () => unknown) => {
    try {
      run();
    } catch (thrown) {
      return asAppError(thrown);
    }
    return undefined;
  };
  const recordedSha = (name: string): string => (JSON.parse(readFileSync(new URL(`./fixtures/validation/${name}.json`, import.meta.url), "utf8")) as { sha256: string }).sha256;

  it("writes the bytes ANAF's validator accepted, with no grant, no files and no network", () => {
    const spy = withFetch(async () => Promise.reject(new Error("building must not call out")));
    const out = buildInvoice(BUILD_CASES["ron-standard"]);
    expect(spy).not.toHaveBeenCalled();
    expect(out.sha256).toBe(recordedSha("ron-standard"));
    expect(out.bytes).toBe(Buffer.byteLength(out.xml, "utf8"));
    expect(out.xml).toContain("<cbc:ID>EXS-2026-0101</cbc:ID>");
    expect(out.invoice.document).toBe("invoice");
    expect(out.totals.currency).toBe("RON");
    expect(out.totals.breakdown.map((b) => b.percent)).toEqual(["21", "11"]);
    expect(out.extern).toBeUndefined();
  });

  it("reads back through the library's own reader", () => {
    const reading: InvoiceViewReading = viewInvoiceXml(buildInvoice(BUILD_CASES["ron-standard"]).xml);
    expect(reading.kind).toBe("view");
  });

  it("takes the fields a person writes, with the defaults left out, and flags a foreign buyer", () => {
    const input: BuildInvoiceInput = {
      number: "EXS-2026-0200",
      issue_date: "2026-10-05",
      due_date: "2026-11-05",
      seller: BUILD_CASES["ron-standard"].seller,
      buyer: { name: "Kunde Beispiel GmbH", vat_id: "DE123456789", address: { street: "Beispielstrasse 1", city: "Berlin", postal_code: "10115", country: "DE" } },
      lines: [{ name: "Consulting", quantity: "2", unit_code: "HUR", price: "100.00", vat_category: "AE", vat_percent: "0" }],
      vat_exemptions: [{ category: "AE" }],
      currency: "EUR",
      vat_exchange_rate: "4.9700",
    };
    const out = buildInvoice(input);
    expect(out.extern).toBe(true);
    expect(out.totals.payable).toBe("200.00");
    expect(out.totals.vatInRon).toBe("0.00");
  });

  it("states the VAT in RON the caller's books hold, in the file and in the totals", () => {
    const input: BuildInvoiceInput = {
      ...BUILD_CASES["ron-standard"],
      currency: "EUR",
      vat_exchange_rate: "4.9700",
      vat_in_ron: "15.91",
      lines: [
        { name: "Adapter", quantity: "1", price: "10.00", vat_percent: "21" },
        { name: "Printed manual", quantity: "1", price: "10.00", vat_percent: "11" },
      ],
    };
    const out = buildInvoice(input);
    expect(out.totals).toMatchObject({ vat: "3.20", vatInRon: "15.91" });
    const reading = viewInvoiceXml(out.xml);
    if (reading.kind !== "view") throw new Error(reading.why);
    expect(reading.view.vat?.totalInTaxCurrency).toEqual({ amount: "15.91", currency: "RON" });
    expect(refused(() => buildInvoice({ ...input, vat_in_ron: "16.00" }))?.message).toContain("vat_in_ron is 16.00");
  });

  it("names every problem at once in a tagged input error", () => {
    const bad = { ...BUILD_CASES["ron-standard"], number: "NO-DIGIT-X", seller: { ...BUILD_CASES["ron-standard"].seller, vat_id: "RO92345673" } };
    const error = refused(() => buildInvoice(bad));
    expect(error?.kind).toBe("input");
    expect(error?.message).toContain("the invoice was not built");
    expect(error?.message).toContain("at least one digit");
    expect(error?.message).toContain("the seller");
  });

  it("names a field the schema refuses, such as an amount typed as a number", () => {
    const error = refused(() => buildInvoice({ ...BUILD_CASES["ron-standard"], lines: [{ name: "x", quantity: "1", price: 5 as unknown as string }] }));
    expect(error?.kind).toBe("input");
    expect(error?.message).toContain("lines.0.price");
  });
});

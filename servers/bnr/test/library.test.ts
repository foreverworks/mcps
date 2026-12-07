/**
 * The library entry point (src/library.ts): the rate in force on a day and the
 * whole fixing of a day, read the way the tools read them, from a stubbed
 * curs.bnr.ro.
 */
import { describe, expect, it } from "vitest";

import { asAppError, makeRatesClient } from "../src/library.js";

const doc = (cubes: Readonly<Record<string, string>>) =>
  `<?xml version="1.0" encoding="utf-8"?><DataSet xmlns="https://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2026-10-16</PublishingDate></Header><Body><OrigCurrency>RON</OrigCurrency>` +
  Object.entries(cubes)
    .map(([date, rates]) => `<Cube date="${date}">${rates}</Cube>`)
    .join("") +
  "</Body></DataSet>";

const FILES: Readonly<Record<string, string>> = {
  "/files/xml/years/nbrfxrates2025.xml": doc({ "2025-12-31": '<Rate currency="EUR">5.0800</Rate><Rate currency="HUF" multiplier="100">1.3301</Rate>' }),
  "/files/xml/years/nbrfxrates2026.xml": doc({
    "2026-01-05": '<Rate currency="EUR">5.0900</Rate>',
    "2026-10-16": '<Rate currency="EUR">5.0910</Rate><Rate currency="HUF" multiplier="100">1.3412</Rate>',
  }),
};

/** 2026-10-18 08:00 in Bucharest, a Sunday. */
const NOW = Date.UTC(2026, 9, 18, 5, 0, 0);

const client = (asked: string[] = []) =>
  makeRatesClient({
    now: () => NOW,
    sleep: async () => undefined,
    fetch: (async (input: Parameters<typeof globalThis.fetch>[0]) => {
      const path = new URL(String(input)).pathname;
      asked.push(path);
      const text = FILES[path];
      return text === undefined ? new Response("Not Found", { status: 404 }) : new Response(text, { headers: { "content-type": "text/xml" } });
    }) as typeof globalThis.fetch,
  });

describe("makeRatesClient", () => {
  it("answers the rate in force on a weekend with the Friday it was published", async () => {
    expect(await client().rateOn("eur", "2026-10-18")).toEqual({ currency: "EUR", date: "2026-10-18", rate: "5.0910", multiplier: 1, publishedOn: "2026-10-16" });
  });

  it("keeps BNR's multiplier and takes December's fixing in the first days of January", async () => {
    expect(await client().rateOn("HUF", "2026-01-02")).toMatchObject({ rate: "1.3301", multiplier: 100, publishedOn: "2025-12-31" });
  });

  it("gives the whole fixing of a day, every currency in it, from one read of the year", async () => {
    const asked: string[] = [];
    const rates = client(asked);
    const fixing = await rates.fixingOn("2026-10-17");
    expect(fixing).toEqual({ date: "2026-10-16", rates: { EUR: { value: "5.0910", multiplier: 1 }, HUF: { value: "1.3412", multiplier: 100 } } });
    await rates.fixingOn("2026-10-18");
    expect(asked).toEqual(["/files/xml/years/nbrfxrates2026.xml"]);
  });

  it("refuses a day after today with the server's tagged error", async () => {
    const thrown = await client().rateOn("EUR", "2026-10-19").catch((e: unknown) => e);
    expect(asAppError(thrown)?.kind).toBe("input");
  });
});

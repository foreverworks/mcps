/**
 * build_invoice: CIUS-RO UBL from fields. Every built file is held to the
 * answer ANAF's validator gave for exactly its bytes (recorded once by
 * scripts/record-validation.ts, test/fixtures/validation), its totals to the
 * kit's EN 16931 rule, and its reading to the line upload_invoice confirms.
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { connectInMemory, documentTotal, guard, inputFilesWith, lineAmount, McpServer, sha256Of } from "@foreverworks/mcp-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Deps, UploadQuery } from "../src/app/ports.js";
import { buildInvoice, builtFileName } from "../src/app/usecases/build.js";
import { uploadConfirmationLine } from "../src/app/usecases/uploads.js";
import { buildInvoiceXml, draftProblems, type InvoiceDraft, normalDraft } from "../src/domain/invoiceBuild.js";
import { verdictOf } from "../src/domain/validation.js";
import { makeFiles, withOutbox } from "../src/infra/files.js";
import { readInvoiceXml, viewInvoiceXml } from "../src/infra/xml.js";
import { type BuildArgs, parseBuildArgs, toDraft } from "../src/mcp/buildArgs.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { BUILD_CASES, type BuildCase, FOREIGN_BUYER_CASES, identifiedVariant, PENDING_RECORDING } from "./buildCases.js";
import { anafStub, errorOf, fakeDeps, tempDir } from "./fixtures.js";

afterEach(() => vi.unstubAllEnvs());

const draftOf = (raw: unknown): InvoiceDraft => normalDraft(toDraft(parseBuildArgs(raw)));
const built = (raw: unknown) => buildInvoiceXml(draftOf(raw));

type Recording = { readonly sha256: string; readonly endpoint: string; readonly recordedOn: string; readonly answer: { stare: string; trace_id: string; Messages?: { message?: string }[] } };
const recording = (name: string): Recording =>
  JSON.parse(readFileSync(new URL(`./fixtures/validation/${name}.json`, import.meta.url), "utf8")) as Recording;

const names = Object.keys(BUILD_CASES) as BuildCase[];
const pending = (name: BuildCase): boolean => (PENDING_RECORDING as readonly string[]).includes(name);
const recordingFile = (name: string) => new URL(`./fixtures/validation/${name}.json`, import.meta.url);
const foreign = (name: BuildCase): name is (typeof FOREIGN_BUYER_CASES)[number] => (FOREIGN_BUYER_CASES as readonly string[]).includes(name);

describe("every built file, against ANAF's recorded verdict on its exact bytes", () => {
  it.each(names.filter(pending))("%s: still to be sent to ANAF's validator (scripts/record-validation.ts --send)", (name) => {
    // Recording needs a call to ANAF. Once the file exists the case is held to it like the rest: drop it from PENDING_RECORDING.
    expect(existsSync(recordingFile(name))).toBe(false);
    expect(built(BUILD_CASES[name]).xml).toContain("<cbc:CustomizationID>");
  });

  it.each(names.filter((n) => !pending(n)))("%s", (name) => {
    const { xml } = built(BUILD_CASES[name]);
    const recorded = recording(name);
    expect(recorded.endpoint).toBe("https://webservicesp.anaf.ro/prod/FCTEL/rest/validare/FACT1");
    // Not these bytes: the builder changed; run scripts/record-validation.ts --send for this case.
    expect(sha256Of(Buffer.from(xml, "utf8"))).toBe(recorded.sha256);
    const verdict = verdictOf(recorded.answer);
    if (!foreign(name)) {
      expect(verdict).toMatchObject({ valid: true, findings: [] });
      return;
    }
    // ANAF's validator has no extern flag: a foreign buyer is refused by its identity check alone...
    expect(verdict.findings).toEqual([{ rule: "ERRIdentif", text: "nu a fost identificat cui cumparator" }]);
    // ...and the same invoice with a Romanian-format buyer id passes everything else.
    const variant = built(identifiedVariant(name)).xml;
    const identified = recording(`${name}.identified`);
    expect(sha256Of(Buffer.from(variant, "utf8"))).toBe(identified.sha256);
    expect(verdictOf(identified.answer)).toMatchObject({ valid: true, findings: [] });
  });
});

describe("the totals, by the one EN 16931 rule", () => {
  it.each(names)("%s: the file states the kit's documentTotal, line by line and per rate", (name) => {
    const draft = draftOf(BUILD_CASES[name]);
    const { xml, totals } = buildInvoiceXml(draft);
    const expected = documentTotal(
      draft.lines.map((l) => ({ price: l.price, quantity: l.quantity, vatPercentage: l.vatPercent, vatCategory: l.vatCategory })),
      draft.currency,
    );
    expect(totals).toMatchObject(expected);
    const reading = viewInvoiceXml(xml);
    if (reading.kind !== "view") throw new Error(reading.why);
    const view = reading.view;
    expect(view.totals).toEqual({ lines: expected.net, taxExclusive: expected.net, taxInclusive: expected.gross, payable: expected.gross });
    expect(view.vat?.total).toBe(expected.vat);
    expect(view.vat?.breakdown?.map((b) => [b.category, b.taxable, b.tax])).toEqual(expected.byRate.map((r) => [r.vatCategory, r.net, r.vat]));
    expect(view.lines.map((l) => l.netAmount)).toEqual(draft.lines.map((l) => lineAmount({ price: l.price, quantity: l.quantity, vatPercentage: l.vatPercent })));
  });

  it("rounds each line, then VAT once per rate on the sum: 16 x 150, 99.99 and 3 x 0.333", () => {
    const { totals } = built(BUILD_CASES["ron-standard"]);
    expect(totals).toMatchObject({ net: "2500.99", vat: "525.11", gross: "3026.10" });
    expect(totals.byRate.map((r) => [r.vatPercentage, r.net, r.vat])).toEqual([
      ["21", "2499.99", "525.00"],
      ["11", "1.00", "0.11"],
    ]);
  });

  it("states the VAT in RON at the rate given, for an invoice in another currency", () => {
    const raw = { ...BUILD_CASES["usd-export"], lines: [{ name: "Support", quantity: "1", price: "1000.00", vat_percent: "21" }] };
    expect(built(raw).totals).toMatchObject({ vat: "210.00", vatInRon: "917.95" });
    expect(built(raw).xml).toContain('<cbc:TaxAmount currencyID="RON">917.95</cbc:TaxAmount>');
  });

  it("is what upload_invoice will confirm: the payable it reads back is the computed total", () => {
    for (const name of names) {
      const { xml, totals } = built(BUILD_CASES[name]);
      const line = uploadConfirmationLine(readInvoiceXml, {
        xml,
        cif: "",
        standard: "UBL",
        extern: false,
        autofactura: false,
        executare: false,
        test: false,
      });
      expect(line).toContain(`payable ${totals.gross} ${totals.currency}`);
    }
  });
});

describe("the draft, held to what ANAF would refuse", () => {
  const base = BUILD_CASES["ron-standard"];
  const problems = (over: Record<string, unknown>) => draftProblems(draftOf({ ...base, ...over }));
  const withSeller = (over: Record<string, unknown>) => ({ seller: { ...base.seller, ...over } });
  const withBuyer = (over: Record<string, unknown>) => ({ buyer: { ...base.buyer, ...over } });

  it("passes a good one", () => {
    expect(problems({})).toEqual([]);
  });

  it("checks the check digits a typo breaks: CIF, CNP, IBAN", () => {
    expect(problems(withSeller({ vat_id: "RO92345675" }))).toEqual([expect.stringContaining("the seller's VAT id")]);
    expect(problems(withBuyer({ vat_id: undefined, company_id: "1850101990008" }))).toEqual([expect.stringContaining("CNP 1850101990008: the CNP fails its control digit")]);
    expect(problems(withBuyer({ vat_id: undefined, company_id: "1850101990007" }))).toEqual([expect.stringContaining("CNP 1850101990007: the CNP's birth date or county code is not real")]);
    expect(problems({ payment: { iban: "RO49AAAA1B31007593840001" } })).toEqual([expect.stringContaining("IBAN")]);
  });

  it("takes a county as CJ or RO-CJ, needs one in Romania, and writes Bucharest's sector as ANAF reads it", () => {
    expect(draftOf({ ...base, ...withBuyer({ address: { ...base.buyer.address, county: "cj" } }) }).buyer.address.county).toBe("RO-CJ");
    expect(problems(withBuyer({ address: { ...base.buyer.address, county: undefined } }))).toEqual([expect.stringContaining("needs its county")]);
    expect(problems(withBuyer({ address: { ...base.buyer.address, county: "XX" } }))).toEqual([expect.stringContaining("not a Romanian county")]);
    expect(draftOf(base).seller.address.city).toBe("SECTOR1");
    expect(problems(withSeller({ address: { ...base.seller.address, city: "Bucuresti" } }))).toEqual([expect.stringContaining("SECTOR1 to SECTOR6")]);
  });

  it("holds each VAT category to its rules", () => {
    const line = (over: Record<string, unknown>) => ({ lines: [{ name: "x", quantity: "1", price: "10", ...over }] });
    expect(problems(line({ vat_percent: "0" }))).toEqual([expect.stringContaining("S needs a rate above 0")]);
    expect(problems(line({ vat_category: "AE", vat_percent: "21" }))).toEqual([expect.stringContaining("AE has a rate of 0")]);
    expect(problems(line({ vat_category: "E" }))).toEqual([expect.stringContaining("needs an exemption reason")]);
    expect(problems({ ...line({ vat_category: "AE" }), ...withBuyer({ vat_id: undefined, company_id: undefined }) })).toContain(
      "reverse charge (AE) needs the buyer's VAT id or company_id (BR-AE-02)",
    );
    expect(problems({ lines: [...base.lines, { name: "x", quantity: "1", price: "1", vat_category: "O" }] })).toEqual(
      expect.arrayContaining([expect.stringContaining("BR-O-11"), expect.stringContaining("BR-O-02")]),
    );
    expect(problems({ ...line({ vat_category: "O" }), ...withSeller({ vat_id: undefined }), ...withBuyer({ vat_id: undefined }) })).toEqual([]);
  });

  it("asks for what EN 16931 and CIUS-RO require around the money", () => {
    expect(problems({ currency: "EUR" })).toEqual([expect.stringContaining("give vat_exchange_rate")]);
    expect(problems({ due_date: undefined, payment: { iban: base.payment.iban } })).toEqual([expect.stringContaining("BR-CO-25")]);
    expect(problems({ payment: { means_code: "30" } })).toEqual([expect.stringContaining("BR-61")]);
    expect(problems({ due_date: "2026-09-01" })).toEqual([expect.stringContaining("before the issue date")]);
    expect(problems({ number: "INV-A" })).toEqual([expect.stringContaining("BR-RO-010")]);
    // The tool's schema refuses a negative price first; the draft's own rule holds for any other caller.
    const draft = draftOf(base);
    expect(draftProblems({ ...draft, lines: [{ ...draft.lines[0]!, price: "-1" }] })).toEqual([expect.stringContaining("never negative")]);
  });

  it("names every problem at once", () => {
    expect(problems({ number: "X", currency: "EUR", ...withSeller({ vat_id: "RO1" }) }).length).toBe(3);
  });
});

describe("the VAT in RON, as the caller's books hold it (vat_in_ron, BT-111)", () => {
  // 2.10 and 1.10 EUR at 4.9700 are 10.437 and 5.467 RON: 10.44 + 5.47 = 15.91 rate by rate, 15.90 converted once.
  const lines = [
    { name: "Adapter", quantity: "1", price: "10.00", vat_percent: "21" },
    { name: "Printed manual", quantity: "1", price: "10.00", vat_percent: "11" },
  ];
  const base = { ...BUILD_CASES["ron-standard"], currency: "EUR", vat_exchange_rate: "4.9700", lines };
  const problems = (over: Record<string, unknown>) => draftProblems(draftOf({ ...base, ...over }));
  const ronVat = (xml: string) => [...xml.matchAll(/<cbc:TaxAmount currencyID="RON">([^<]*)</g)].map((m) => m[1]);

  it("converts the total once when it is left out, and states the figure given otherwise, changing nothing else", () => {
    const without = built(base);
    const given = built({ ...base, vat_in_ron: "15.91" });
    expect([without.totals.vatInRon, ronVat(without.xml)]).toEqual(["15.90", ["15.90"]]);
    expect([given.totals.vatInRon, ronVat(given.xml)]).toEqual(["15.91", ["15.91"]]);
    expect(given.xml).toBe(without.xml.replace('currencyID="RON">15.90<', 'currencyID="RON">15.91<'));
    expect({ ...given.totals, vatInRon: undefined }).toEqual({ ...without.totals, vatInRon: undefined });
    expect(built({ ...base, vat_in_ron: "15.90" }).xml).toBe(without.xml);
  });

  it("writes it with two decimals, and negative on an invoice that reverses an earlier one", () => {
    expect(ronVat(built({ ...base, vat_in_ron: "15.9" }).xml)).toEqual(["15.90"]);
    const reversed = { ...base, lines: lines.map((l) => ({ ...l, quantity: "-1" })) };
    expect(ronVat(built({ ...reversed, vat_in_ron: "-15.91" }).xml)).toEqual(["-15.91"]);
    expect(draftProblems(draftOf({ ...reversed, vat_in_ron: "15.91" }))).toEqual([expect.stringContaining("-15.90 RON")]);
  });

  it("takes what rounding each rate explains, on both sides, and refuses a ban more", () => {
    for (const ok of ["15.89", "15.90", "15.91"]) expect(problems({ vat_in_ron: ok })).toEqual([]);
    expect(problems({ vat_in_ron: "15.92" })).toEqual([
      "vat_in_ron is 15.92, but the VAT of 3.20 EUR at 4.9700 is 15.90 RON; rounding each VAT rate separately explains a difference of at most 0.015",
    ]);
    expect(problems({ vat_in_ron: "15.88" })).toEqual([expect.stringContaining("at most 0.015")]);
    // With no VAT there is nothing to round: the only figure is 0.
    const exempt = { lines: [{ ...lines[0], vat_category: "Z", vat_percent: "0" }] };
    expect(problems({ ...exempt, vat_in_ron: "0.00" })).toEqual([]);
    expect(problems({ ...exempt, vat_in_ron: "0.01" })).toEqual([expect.stringContaining("at most 0.005")]);
  });

  it("refuses it on an invoice in RON, with more than two decimals, and without the exchange rate", () => {
    expect(problems({ currency: "RON", vat_exchange_rate: undefined, vat_in_ron: "3.20" })).toEqual([expect.stringContaining("vat_in_ron is for an invoice in another currency")]);
    expect(problems({ vat_in_ron: "15.905" })).toEqual([expect.stringContaining("at most 2 decimals, got 15.905")]);
    expect(problems({ vat_exchange_rate: undefined, vat_in_ron: "15.91" })).toEqual([expect.stringContaining("give vat_exchange_rate")]);
    expect(() => draftOf({ ...base, vat_in_ron: "15,91" })).toThrow();
  });
});

describe("intra-community supply of goods (K)", () => {
  const base = BUILD_CASES["k-intra-community"];
  const problems = (over: Record<string, unknown>) => draftProblems(draftOf({ ...base, ...over }));

  it("writes the delivery as cac:Delivery with its date and a cac:DeliveryLocation address, VAT 0 and VATEX-EU-IC", () => {
    const { xml, totals } = built(base);
    expect(totals).toMatchObject({ net: "7500.00", vat: "0.00", gross: "7500.00", vatInRon: "0.00" });
    expect(xml).toContain(
      [
        "  <cac:Delivery>",
        "    <cbc:ActualDeliveryDate>2026-10-07</cbc:ActualDeliveryDate>",
        "    <cac:DeliveryLocation>",
        "      <cac:Address>",
        "        <cbc:StreetName>Lagerweg 12</cbc:StreetName>",
        "        <cbc:CityName>Berlin</cbc:CityName>",
        "        <cbc:PostalZone>12099</cbc:PostalZone>",
        "        <cbc:CountrySubentity>DE-BE</cbc:CountrySubentity>",
        "        <cac:Country>",
        "          <cbc:IdentificationCode>DE</cbc:IdentificationCode>",
        "        </cac:Country>",
        "      </cac:Address>",
        "    </cac:DeliveryLocation>",
        "  </cac:Delivery>",
      ].join("\n"),
    );
    expect(xml).toContain("<cbc:TaxExemptionReasonCode>VATEX-EU-IC</cbc:TaxExemptionReasonCode>");
    expect(xml).toContain("<cbc:ID>K</cbc:ID>");
    expect(problems({})).toEqual([]);
  });

  it("is read back by the same reading upload_invoice confirms, delivery included", () => {
    const reading = viewInvoiceXml(built(base).xml);
    if (reading.kind !== "view") throw new Error(reading.why);
    expect(reading.view.delivery).toMatchObject({ date: "2026-10-07", address: { city: "Berlin", country: "DE" } });
    expect(reading.view.vat?.breakdown?.map((b) => [b.category, b.tax, b.exemptionReasonCode])).toEqual([["K", "0.00", "VATEX-EU-IC"]]);
  });

  it("takes the invoice period for the delivery date (BR-IC-11)", () => {
    const { delivery_date: _date, ...without } = base;
    expect(problems({ delivery_date: undefined })).toEqual([expect.stringContaining("BR-IC-11")]);
    expect(draftProblems(draftOf({ ...without, invoice_period: { start: "2026-09-01", end: "2026-09-30" } }))).toEqual([]);
    expect(draftProblems(draftOf({ ...without, invoice_period: {} }))).toEqual([expect.stringContaining("BR-IC-11")]);
    const xml = buildInvoiceXml(draftOf({ ...without, invoice_period: { end: "2026-09-30" } })).xml;
    expect(xml).not.toContain("ActualDeliveryDate");
  });

  it("needs the deliver-to country (BR-IC-12) and, with an address, CIUS-RO's street, city and county", () => {
    expect(problems({ delivery_address: undefined })).toEqual([expect.stringContaining("BR-IC-12")]);
    expect(problems({ delivery_address: { country: "DE" } })).toEqual([
      expect.stringContaining("BR-RO-180"),
      expect.stringContaining("BR-RO-201"),
      expect.stringContaining("BR-RO-211"),
    ]);
    // The tool's schema refuses a missing or malformed country and an over-long street first; the draft's own rules hold for any other caller.
    expect(() => draftOf({ ...base, delivery_address: { street: "Lagerweg 12" } })).toThrow();
    expect(() => draftOf({ ...base, delivery_address: { ...base.delivery_address, country: "DEU" } })).toThrow();
    const draft = draftOf(base);
    const address = (over: Record<string, unknown>) => ({ ...draft, deliveryAddress: { ...draft.deliveryAddress!, ...over } });
    expect(draftProblems(address({ country: "DEU" }))).toEqual([expect.stringContaining("two-letter")]);
    expect(draftProblems(address({ street: "x".repeat(151) }))).toEqual([expect.stringContaining("at most 150")]);
  });

  it("holds a delivery in Romania to its county and Bucharest's sector (BR-RO-202, BR-RO-212)", () => {
    const ro = { street: "Strada Depozitului 9", postal_code: "012345", country: "RO" };
    expect(problems({ delivery_address: { ...ro, city: "Cluj-Napoca", county: "cj" } })).toEqual([]);
    expect(draftOf({ ...base, delivery_address: { ...ro, city: "sector 2", county: "b" } }).deliveryAddress).toMatchObject({ city: "SECTOR2", county: "RO-B" });
    expect(problems({ delivery_address: { ...ro, city: "Bucuresti", county: "B" } })).toEqual([expect.stringContaining("SECTOR1 to SECTOR6")]);
    expect(problems({ delivery_address: { ...ro, city: "Cluj-Napoca", county: "XX" } })).toEqual([expect.stringContaining("not a Romanian county")]);
  });

  it("needs both VAT ids (BR-IC-02), a rate of 0 (BR-IC-05) and the exemption in the file (BR-IC-10)", () => {
    const buyer = (over: Record<string, unknown>) => ({ buyer: { ...base.buyer, ...over } });
    expect(problems(buyer({ vat_id: undefined, company_id: "91122338" }))).toEqual([expect.stringContaining("BR-IC-02")]);
    expect(problems({ seller: { ...base.seller, vat_id: undefined } })).toEqual([expect.stringContaining("the seller's VAT id")]);
    expect(problems({ lines: [{ name: "x", quantity: "1", price: "10", vat_category: "K", vat_percent: "21" }] })).toEqual([expect.stringContaining("K has a rate of 0")]);
    // A caller's own reason replaces the default code.
    const own = built({ ...base, vat_exemptions: [{ category: "K", reason: "Scutit de TVA, livrare intracomunitara" }] }).xml;
    expect(own).toContain("<cbc:TaxExemptionReason>Scutit de TVA, livrare intracomunitara</cbc:TaxExemptionReason>");
    expect(own).not.toContain("VATEX-EU-IC");
  });

  it("does not mix amounts with a float: a fractional quantity stays an exact decimal", () => {
    const { totals } = built({ ...base, lines: [{ name: "Cable", quantity: "0.1", price: "0.2", vat_category: "K" }, { name: "Cable", quantity: "3", price: "0.1", vat_category: "K" }] });
    expect(totals).toMatchObject({ net: "0.32", vat: "0.00", gross: "0.32" });
  });
});

describe("several preceding invoices (BG-3)", () => {
  const base = BUILD_CASES["final-three-advances"];
  const problems = (over: Record<string, unknown>) => draftProblems(draftOf({ ...base, ...over }));

  it("writes one cac:BillingReference per invoice, in the order given", () => {
    const { xml } = built(base);
    const refs = [...xml.matchAll(/<cac:BillingReference>[\s\S]*?<\/cac:BillingReference>/g)].map((m) => m[0]);
    expect(refs).toHaveLength(3);
    expect(refs.map((r) => [/<cbc:ID>([^<]*)/.exec(r)?.[1], /<cbc:IssueDate>([^<]*)/.exec(r)?.[1]])).toEqual([
      ["EXS-2026-0201", "2026-07-01"],
      ["EXS-2026-0202", "2026-08-03"],
      ["EXS-2026-0203", "2026-09-01"],
    ]);
    const reading = viewInvoiceXml(xml);
    if (reading.kind !== "view") throw new Error(reading.why);
    expect(reading.view.precedingInvoices?.map((p) => p.number)).toEqual(["EXS-2026-0201", "EXS-2026-0202", "EXS-2026-0203"]);
    expect(built(base).totals).toMatchObject({ net: "10000.00", vat: "2100.00", gross: "12100.00" });
  });

  it("keeps the single preceding_invoice working, byte for byte as a list of one", () => {
    const single = { ...BUILD_CASES["storno"] };
    const listed = { ...single, preceding_invoice: undefined, preceding_invoices: [single.preceding_invoice] };
    expect(built(single).xml).toBe(built(listed).xml);
    expect(built(single).xml.match(/<cac:BillingReference>/g)).toHaveLength(1);
  });

  it("refuses both fields at once, an empty list and an invalid entry", () => {
    expect(problems({ preceding_invoice: { number: "EXS-2026-0200" } })).toEqual([expect.stringContaining("not both")]);
    expect(() => draftOf({ ...base, preceding_invoices: [] })).toThrow();
    expect(() => draftOf({ ...base, preceding_invoices: [{ issue_date: "2026-07-01" }] })).toThrow();
    expect(() => draftOf({ ...base, preceding_invoices: [{ number: "x".repeat(201) }] })).toThrow();
    // A calendar date that does not exist is not an xs:date (BR-RO-DT004): the schema's pattern lets it by, the draft does not.
    expect(problems({ preceding_invoices: [{ number: "EXS-2026-0201", issue_date: "2026-02-30" }] })).toEqual([expect.stringContaining("YYYY-MM-DD")]);
    const draft = draftOf(base);
    expect(draftProblems({ ...draft, precedingInvoices: [{ number: "x".repeat(201) }] })).toEqual([expect.stringContaining("at most 200")]);
  });
});

describe("build_invoice, the use case", () => {
  const depsWithOutbox = (): Deps => {
    const base = fakeDeps();
    mkdirSync(base.paths.downloadsDir, { recursive: true });
    return { ...base, files: makeFiles(withOutbox(inputFilesWith([]), base.paths.downloadsDir)) };
  };
  /** build_invoice with an outbox, which answers with the path of what it saved. */
  const saved = async (deps: Deps, build: ReturnType<typeof args>) => {
    const out = await buildInvoice(deps, build);
    if (!("path" in out)) throw new Error("expected a file in the outbox");
    return out;
  };
  const args = (raw: unknown, over: { fileName?: string; saveDir?: string } = {}) => ({ draft: toDraft(parseBuildArgs(raw)), fileName: over.fileName ?? "", saveDir: over.saveDir ?? "" });

  it("saves the file to the outbox under the invoice number, with its sha256 and totals", async () => {
    const deps = depsWithOutbox();
    const out = await saved(deps, args(BUILD_CASES["ron-standard"]));
    const bytes = readFileSync(out.path);
    expect(out).toMatchObject({
      path: join(deps.paths.downloadsDir, "EXS-2026-0101.xml"),
      bytes: bytes.length,
      sha256: sha256Of(bytes),
      invoice: { number: "EXS-2026-0101", payable: "3026.10", currency: "RON", seller: { cif: "RO92345672" } },
      totals: { lines: "2500.99", vat: "525.11", payable: "3026.10", currency: "RON" },
    });
    expect(out.sha256).toBe(recording("ron-standard").sha256);
    expect(out).not.toHaveProperty("extern");
  });

  it("finds the same file for the same invoice, and never replaces a different one", async () => {
    const deps = depsWithOutbox();
    const first = await saved(deps, args(BUILD_CASES["ron-standard"]));
    expect((await saved(deps, args(BUILD_CASES["ron-standard"]))).path).toBe(first.path);
    const changed = await saved(deps, args({ ...BUILD_CASES["ron-standard"], notes: ["Changed."] }));
    expect(changed.path).toBe(join(deps.paths.downloadsDir, "EXS-2026-0101-2.xml"));
    expect(readFileSync(first.path).toString()).toContain("Thank you for your business.");
  });

  it("says a foreign buyer's file goes up with extern: true", async () => {
    expect(await buildInvoice(depsWithOutbox(), args(BUILD_CASES["eur-reverse-charge"]))).toMatchObject({ extern: true });
  });

  it("writes only inside the outbox, under a name it can hold, and nothing at all for a draft with problems", async () => {
    const deps = depsWithOutbox();
    expect(builtFileName("EXS 2026/0101")).toBe("EXS-2026-0101.xml");
    expect(builtFileName("../../x.XML")).toBe("x.xml");
    expect((await saved(deps, args(BUILD_CASES["storno"], { saveDir: "2026-10", fileName: "storno" }))).path).toBe(
      join(deps.paths.downloadsDir, "2026-10", "storno.xml"),
    );
    expect(await errorOf(() => buildInvoice(deps, args(BUILD_CASES["storno"], { saveDir: "../elsewhere" })))).toMatchObject({ kind: "input" });
    expect(await errorOf(() => buildInvoice(deps, args({ ...BUILD_CASES["storno"], number: "STORNO" })))).toMatchObject({
      kind: "input",
      message: expect.stringContaining("BR-RO-010"),
    });
  });
});

describe("the outbox as an input root", () => {
  it("lets a tool read a file this server saved there by its path, and nothing else through it", async () => {
    const outbox = tempDir("outbox");
    const inbox = tempDir("inbox");
    writeFileSync(join(outbox, "built.xml"), "<Invoice/>");
    writeFileSync(join(inbox, "given.xml"), "<CreditNote/>");
    symlinkSync(join(inbox, "given.xml"), join(outbox, "planted.xml"));
    const read = withOutbox(inputFilesWith([inbox]), outbox);
    expect((await read({ path: join(outbox, "built.xml") })).bytes.toString()).toBe("<Invoice/>");
    expect((await read({ path: "given.xml" })).bytes.toString()).toBe("<CreditNote/>");
    await expect(read({ path: join(outbox, "planted.xml") })).rejects.toMatchObject({ error: { code: "symlink" } });
    expect(read.where).toContain("outbox");
  });
});

describe("build_invoice, then validate_invoice and upload_invoice by the path it answered", () => {
  it("hands the exact bytes on, through the guard", async () => {
    const base = fakeDeps();
    mkdirSync(base.paths.downloadsDir, { recursive: true });
    const sent: UploadQuery[] = [];
    const validated: string[] = [];
    const deps: Deps = {
      ...base,
      files: makeFiles(withOutbox(inputFilesWith([]), base.paths.downloadsDir)),
      anaf: anafStub({
        validate: async (xml) => (validated.push(xml), { stare: "ok", trace_id: "t" }),
        uploadInvoice: async (q) => (sent.push(q), { header: { executionStatus: 0, indexIncarcare: 5001 }, raw: '<header ExecutionStatus="0" index_incarcare="5001"/>' }),
      }),
    };
    const server = new McpServer({ name: "anaf-efactura", version: "test" });
    registerAll(guard(server, { service: "anaf-efactura", policy: POLICY, log: () => undefined }), deps);
    const client = await connectInMemory(server);
    type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
    const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Result;

    const build = await call("build_invoice", BUILD_CASES["ron-standard"] as unknown as BuildArgs);
    expect(build.isError).toBeFalsy();
    expect(build.structuredContent).toEqual(JSON.parse(build.content[0]?.text ?? "{}"));
    const { path, sha256 } = build.structuredContent as { path: string; sha256: string };

    const validation = await call("validate_invoice", { xml: { path } });
    expect(JSON.parse(validation.content[0]?.text ?? "{}")).toMatchObject({ valid: true, file: { sha256 } });
    expect(sha256Of(Buffer.from(validated[0] ?? "", "utf8"))).toBe(sha256);

    // upload_invoice reads its file in the policy, before anyone is asked, with the service's reader.
    vi.stubEnv("ANAF_DOWNLOADS_DIR", base.paths.downloadsDir);
    const upload = await call("upload_invoice", { xml: { path }, test: true });
    expect(JSON.parse(upload.content[0]?.text ?? "{}")).toMatchObject({ ok: true, environment: "test", sha256, invoice: { payable: "3026.10" } });
    expect(sha256Of(sent[0]?.xml ?? Buffer.alloc(0))).toBe(sha256);
  });
});

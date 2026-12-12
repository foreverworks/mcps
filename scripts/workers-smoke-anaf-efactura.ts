/**
 * What scripts/workers-smoke.ts runs against anaf-efactura's Worker bundle in
 * workerd: its variables (only the toolsets that need no ANAF grant) and a
 * live call of each of the seven tools it serves, in the order one builds an
 * invoice and checks it: the registry lookup, build_invoice, parse_invoice,
 * validate_invoice, invoice_pdf and verify_signature, each fed what the one
 * before answered. Every value is public or made up; the calls that reach ANAF
 * go to its public services, which allow about one request a second, so each
 * step waits before the next.
 */
import { createHash } from "node:crypto";

import type { LiveStep } from "./workers-smoke.js";
import { sealFor } from "../servers/anaf-efactura/test/sealFixtures.js";

/** The variables the Worker is deployed with: the toolsets that need no grant, which is all a public server may load. */
export const SMOKE_ENV: Readonly<Record<string, string>> = { ANAF_EFACTURA_TOOLSETS: "registry,documents" };

/** A public company's fiscal code, a retailer's. */
const PUBLIC_CIF = "2816464";

/** An invented invoice, the one build_invoice's own tests are held to (test/buildCases.ts), cut to one line. */
const DRAFT = {
  number: "EXS-2026-0101",
  issue_date: "2026-10-01",
  due_date: "2026-10-31",
  seller: {
    name: "Exemplu Software SRL",
    vat_id: "RO92345672",
    company_id: "J99/1234/2020",
    address: { street: "Strada Exemplului 1", city: "Sector 1", postal_code: "010101", county: "B", country: "RO" },
    contact: { name: "Ana Popescu", phone: "0700000000", email: "ana@example.com" },
  },
  buyer: {
    name: "Client Exemplu SRL",
    vat_id: "RO87654329",
    company_id: "J99/345/2019",
    address: { street: "Strada Clientului 2", city: "Cluj-Napoca", postal_code: "400001", county: "CJ" },
  },
  payment: { iban: "RO49AAAA1B31007593840000", account_name: "Exemplu Software SRL" },
  lines: [{ name: "Software development", quantity: "16", unit_code: "HUR", price: "150.00", vat_percent: "21" }],
};

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The invoice build_invoice attached, from what the first steps stored. */
const invoiceXml = (state: Map<string, string>): string => state.get("xml") ?? "";

export const STEPS: readonly LiveStep[] = [
  {
    tool: "lookup_company",
    sdk: true,
    arguments: () => ({ cifs: [PUBLIC_CIF] }),
    check: (result) => (JSON.stringify(result.data).includes("DEDEMAN") ? undefined : "the registry did not name the company"),
  },
  {
    tool: "build_invoice",
    arguments: () => DRAFT,
    check: (result, state) => {
      const xml = result.resources.find((r) => r.mimeType === "application/xml")?.text;
      if (xml === undefined) return "no invoice attached";
      state.set("xml", xml);
      const reported = (result.data as { sha256?: string } | undefined)?.sha256;
      return reported === sha256(xml) ? undefined : `the attached XML hashes to ${sha256(xml)}, the answer says ${reported}`;
    },
  },
  {
    tool: "parse_invoice",
    arguments: (state) => ({ xml: invoiceXml(state) }),
    check: (result) => {
      const parsed = result.data as { invoice?: { number?: string; seller?: { vatId?: string }; totals?: { payable?: string } } } | undefined;
      return parsed?.invoice?.number === "EXS-2026-0101" && parsed.invoice.seller?.vatId === "RO92345672" && parsed.invoice.totals?.payable === "2904.00"
        ? undefined
        : `read ${JSON.stringify(parsed?.invoice).slice(0, 200)}`;
    },
  },
  {
    tool: "validate_invoice",
    arguments: (state) => ({ xml: invoiceXml(state) }),
    check: (result, state) => {
      const answer = result.data as { valid?: boolean; file?: { sha256?: string } } | undefined;
      return answer?.valid === true && answer.file?.sha256 === sha256(invoiceXml(state)) ? undefined : `ANAF said ${JSON.stringify(answer).slice(0, 300)}`;
    },
  },
  {
    // The server asks ANAF to validate and then to convert: two requests.
    tool: "invoice_pdf",
    pauseMs: 3_000,
    arguments: (state) => ({ xml: invoiceXml(state) }),
    check: (result) => {
      const pdf = result.resources.find((r) => r.mimeType === "application/pdf");
      return pdf?.blob !== undefined && Buffer.from(pdf.blob, "base64").subarray(0, 5).toString("latin1") === "%PDF-" ? undefined : "no PDF attached";
    },
  },
  {
    // A seal made with the test certificates (test/fixtures/seal): the server parses its certificate, finds no CA it trusts, and asks ANAF, which refuses it.
    tool: "verify_signature",
    arguments: (state) => ({ xml: invoiceXml(state), signature: sealFor(Buffer.from(invoiceXml(state), "utf8")).toString("utf8") }),
    check: (result) => {
      const answer = result.data as { valid?: boolean; checkedBy?: string; localInconclusive?: string } | undefined;
      return answer?.valid === false && answer.checkedBy === "anaf" && /not issued by a CA this server trusts/.test(answer.localInconclusive ?? "")
        ? undefined
        : `answered ${JSON.stringify(answer).slice(0, 300)}`;
    },
  },
];

import { type HttpFailure, liveFetch, makeHttp, makePacer } from "@foreverworks/mcp-kit";

import type { AnafPort, BalanceSheet, VatRecord } from "../app/ports.js";
import { fail } from "../domain/errors.js";
import { integerText } from "../domain/indicators.js";

/**
 * ANAF's two free public web services, no key, read 2026-12-05:
 *
 * - The VAT payer registry, `POST /api/PlatitorTvaRest/v9/tva` with
 *   `[{cui, data}]`, up to 100 codes a request: identity, VAT and VAT on
 *   collection periods, split VAT, the inactive flag, e-Factura registration,
 *   addresses. ANAF asks for at most one request a second.
 * - The balance-sheet service, `GET /bilant?an=YYYY&cui=N`: the indicators of
 *   one company's statement for one year, with their labels.
 *
 * Indicator values arrive as JSON numbers. They are read from the response's
 * own text (JSON.parse's source access), so a value is the digits ANAF sent,
 * never a float.
 */
export const ANAF_BASE = "https://webservicesp.anaf.ro";
const PACE_MS = 1_100;

/** Names the web services to the kit's shared pacer: on a Worker with the MCP_PACER binding, every isolate takes its turns from one place. */
const PACE_KEY = "anaf-webservicesp";

/** How long one request may take; a turn that would come later is refused rather than queued past it. */
const TIMEOUT_MS = 30_000;

type VatAnswer = {
  readonly found?: readonly RawVat[];
  readonly notFound?: readonly (number | string)[];
};
type RawVat = {
  readonly date_generale?: Readonly<Record<string, string | number | boolean | null>>;
  readonly inregistrare_scop_Tva?: { readonly scpTVA?: boolean; readonly perioade_TVA?: readonly Readonly<Record<string, string>>[] };
  readonly inregistrare_RTVAI?: Readonly<Record<string, string | boolean>>;
  readonly stare_inactiv?: Readonly<Record<string, string | boolean>>;
  readonly inregistrare_SplitTVA?: Readonly<Record<string, string | boolean>>;
  readonly adresa_sediu_social?: Readonly<Record<string, string>>;
  readonly adresa_domiciliu_fiscal?: Readonly<Record<string, string>>;
};

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : typeof v === "number" ? String(v) : undefined);
const date = (v: unknown): string | undefined => {
  const t = text(v);
  if (t === undefined) return undefined;
  const ro = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(t);
  return ro !== null ? `${ro[3]}-${ro[2]}-${ro[1]}` : t;
};

const addressOf = (a: Readonly<Record<string, string>> | undefined, p: "s" | "d"): string | undefined => {
  if (a === undefined) return undefined;
  const parts = [a[`${p}denumire_Strada`], a[`${p}numar_Strada`] ? `nr. ${a[`${p}numar_Strada`]}` : undefined, a[`${p}detalii_Adresa`], a[`${p}denumire_Localitate`], a[`${p}denumire_Judet`]]
    .map(text)
    .filter((x) => x !== undefined);
  return parts.length > 0 ? parts.join(", ") : undefined;
};

/** One registry record, in English. */
export const vatRecordOf = (raw: RawVat): VatRecord => {
  const g = raw.date_generale ?? {};
  const periods = raw.inregistrare_scop_Tva?.perioade_TVA ?? [];
  const inactive = raw.stare_inactiv ?? {};
  const onCollection = raw.inregistrare_RTVAI ?? {};
  return {
    cui: Number(g["cui"]),
    name: text(g["denumire"]) ?? "",
    ...(text(g["nrRegCom"]) !== undefined ? { registration: text(g["nrRegCom"])! } : {}),
    ...(text(g["cod_CAEN"]) !== undefined ? { caen: text(g["cod_CAEN"])! } : {}),
    ...(text(g["forma_juridica"]) !== undefined ? { legalForm: text(g["forma_juridica"])! } : {}),
    ...(text(g["stare_inregistrare"]) !== undefined ? { registrationState: text(g["stare_inregistrare"])! } : {}),
    ...(text(g["organFiscalCompetent"]) !== undefined ? { taxOffice: text(g["organFiscalCompetent"])! } : {}),
    ...(addressOf(raw.adresa_sediu_social, "s") !== undefined ? { registeredOffice: addressOf(raw.adresa_sediu_social, "s")! } : {}),
    ...(addressOf(raw.adresa_domiciliu_fiscal, "d") !== undefined ? { fiscalAddress: addressOf(raw.adresa_domiciliu_fiscal, "d")! } : {}),
    vatPayer: raw.inregistrare_scop_Tva?.scpTVA === true,
    vatPeriods: periods.map((p) => ({
      ...(date(p["data_inceput_ScpTVA"]) !== undefined ? { from: date(p["data_inceput_ScpTVA"])! } : {}),
      ...(date(p["data_sfarsit_ScpTVA"]) !== undefined ? { to: date(p["data_sfarsit_ScpTVA"])! } : {}),
      ...(text(p["mesaj_ScpTVA"]) !== undefined ? { note: text(p["mesaj_ScpTVA"])! } : {}),
    })),
    vatOnCollection: onCollection["statusTvaIncasare"] === true,
    splitVat: raw.inregistrare_SplitTVA?.["statusSplitTVA"] === true,
    inactive: inactive["statusInactivi"] === true,
    ...(date(inactive["dataInactivare"]) !== undefined ? { inactiveSince: date(inactive["dataInactivare"])! } : {}),
    ...(date(inactive["dataRadiere"]) !== undefined ? { deregisteredOn: date(inactive["dataRadiere"])! } : {}),
    eFactura: g["statusRO_e_Factura"] === true,
    ...(date(g["data_inreg_Reg_RO_e_Factura"]) !== undefined ? { eFacturaSince: date(g["data_inreg_Reg_RO_e_Factura"])! } : {}),
  };
};

type RawBilant = { readonly an?: number; readonly cui?: number; readonly deni?: string; readonly caen?: number | string; readonly den_caen?: string; readonly i?: readonly { readonly indicator?: string; readonly val_indicator?: string; readonly val_den_indicator?: string }[] };

/** JSON whose numbers stay the digits they were sent as. */
export const parseExact = (body: string): unknown =>
  JSON.parse(body, function (this: unknown, _key: string, value: unknown, context?: { source?: string }) {
    return typeof value === "number" && context?.source !== undefined ? context.source : value;
  } as (this: unknown, key: string, value: unknown) => unknown);

export const balanceSheetOf = (raw: RawBilant, year: number): BalanceSheet | undefined => {
  const values = (raw.i ?? []).flatMap((i) => {
    const code = (i.indicator ?? "").toUpperCase();
    const value = integerText(i.val_indicator);
    return /^I\d+$/.test(code) && value !== undefined ? [{ code, label: (i.val_den_indicator ?? "").trim(), value }] : [];
  });
  if (values.length === 0) return undefined;
  return { year, ...(raw.caen !== undefined && String(raw.caen) !== "0" ? { caen: String(raw.caen).padStart(4, "0") } : {}), ...(raw.den_caen ? { caenName: raw.den_caen } : {}), values };
};

/**
 * A request in which ANAF knows none of the codes is answered HTTP 404 with the
 * usual body: `found` an empty array and `notFound` the codes. That is an
 * answer ("no record"), not a failure. A 404 with any other body (an HTML page,
 * nothing, another shape) stays a failure.
 */
const noRecordAnswer = (failure: HttpFailure): VatAnswer | undefined => {
  if (failure.kind !== "rejected" || failure.status !== 404) return undefined;
  const body = failure.body as { readonly found?: unknown; readonly notFound?: unknown } | null | undefined;
  if (typeof body !== "object" || body === null || !Array.isArray(body.found) || body.found.length !== 0) return undefined;
  const codes = body.notFound;
  return Array.isArray(codes) && codes.length > 0 && codes.every((code) => typeof code === "number") ? { found: [], notFound: codes as number[] } : undefined;
};

/** Thrown by the VAT request's failure handler to carry that answer out of the HTTP loop; `vat` catches it. */
type NoRecord = { readonly noRecord: VatAnswer };
const isNoRecord = (thrown: unknown): thrown is NoRecord => typeof thrown === "object" && thrown !== null && "noRecord" in thrown;

const failureFor = (failure: HttpFailure): never => fail({ kind: "api", service: "ANAF", status: failure.kind === "transport" ? 0 : failure.status, message: failure.message });

export type AnafOptions = { readonly fetch?: typeof fetch; readonly base?: string; readonly sleep?: (ms: number) => Promise<unknown> };

export const makeAnaf = ({ fetch: injected, base = ANAF_BASE, sleep }: AnafOptions = {}): AnafPort => {
  const policy = {
    service: "ANAF",
    isRetryable: (status: number) => status === 429 || status >= 500,
    attempts: 2,
    timeoutMs: TIMEOUT_MS,
    headers: { "user-agent": "mcps-romania-companies/1.0 (+https://github.com/foreverworks/mcps)" },
    fetch: injected ?? liveFetch,
    ...(sleep !== undefined ? { sleep } : {}),
  };
  const http = makeHttp({ ...policy, fail: failureFor });
  // The VAT registry's own client: the one that reads a 404 with the registry's body as an answer.
  const vatHttp = makeHttp({
    ...policy,
    fail: (failure) => {
      const none = noRecordAnswer(failure);
      if (none !== undefined) throw { noRecord: none } satisfies NoRecord;
      return failureFor(failure);
    },
  });
  const paced = makePacer(PACE_MS, { key: PACE_KEY, maxWaitMs: TIMEOUT_MS, ...(sleep !== undefined ? { sleep } : {}) });
  return {
    vat: async (cuis, day) => {
      const out: VatRecord[] = [];
      const missing: number[] = [];
      for (let i = 0; i < cuis.length; i += 100) {
        const chunk = cuis.slice(i, i + 100);
        // A lookup is a read: POST only because the service takes its list in the body.
        const answer = await paced(() =>
          vatHttp<VatAnswer>(`${base}/api/PlatitorTvaRest/v9/tva`, { method: "POST", json: chunk.map((cui) => ({ cui, data: day })), idempotent: true }).catch((thrown: unknown) => {
            if (isNoRecord(thrown)) return thrown.noRecord;
            throw thrown;
          }),
        );
        for (const raw of answer.found ?? []) out.push(vatRecordOf(raw));
        for (const n of answer.notFound ?? []) missing.push(Number(n));
      }
      return { found: out, notFound: missing };
    },
    balanceSheet: async (cui, year) => {
      const body = await paced(() => http<string>(`${base}/bilant`, { query: { an: year, cui }, as: "text" }));
      const raw = parseExact(body) as RawBilant;
      return balanceSheetOf(raw, year);
    },
  };
};

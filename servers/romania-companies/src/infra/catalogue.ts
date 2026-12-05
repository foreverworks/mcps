import { createHash } from "node:crypto";

import { type HttpFailure, type HttpRequest, liveFetch, makeHttp } from "@foreverworks/mcp-kit";

import { drift, fail } from "../domain/errors.js";

/**
 * Where the open data is, read from data.gov.ro's catalogue (CKAN) every time,
 * never written here. Read 2026-12-05:
 *
 * - ONRC publishes a new snapshot of the trade register about once a month as
 *   its own dataset ("firme-04-11-2026"), with the CSV files OD_FIRME,
 *   OD_REPREZENTANTI_LEGALI, OD_STARE_FIRMA, OD_CAEN_AUTORIZAT,
 *   OD_REPREZENTANTI_IF and OD_SUCURSALE_ALTE_STATE_MEMBRE, and beside it a
 *   "nomenclatoare-..." dataset that decodes the status and CAEN codes. The
 *   newest dataset holding OD_FIRME is the snapshot.
 * - The Ministry of Finance (organisation `mfp`) publishes one dataset per
 *   year, "situatii_financiare_2025", with one file per kind of filer
 *   (WEB_UU_AN2025.txt for abridged statements, WEB_BL_BS_SL_AN2025.txt for
 *   full ones, WEB_ONG_AN2025.txt for non-profits, ...) and a small CSV per
 *   kind naming each column. Corrected files appear later, in the same
 *   dataset ("WEB_UU_AN2023 - actualizat"), in a second one
 *   ("situatii_financiare_2024_actualizat"), or in a later year's dataset (the
 *   2021 one republished 2012 to 2019). So the year comes from the file's name,
 *   and for each year and kind the newest file wins.
 */
export const DATA_GOV_BASE = "https://data.gov.ro";
export const USER_AGENT = "mcps-romania-companies/1.0 (+https://github.com/foreverworks/mcps)";

type CkanResource = {
  readonly id?: string;
  readonly name?: string | null;
  readonly url?: string;
  readonly last_modified?: string | null;
  readonly created?: string | null;
  readonly size?: number | null;
  readonly format?: string | null;
};
type CkanDataset = {
  readonly name?: string;
  readonly title?: string;
  readonly metadata_created?: string;
  readonly license_title?: string;
  readonly license_url?: string;
  readonly resources?: readonly CkanResource[];
};
type CkanSearch = { readonly success?: boolean; readonly result?: { readonly results?: readonly CkanDataset[] } };

/** One file of a dataset. */
export type Resource = {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  /** last_modified, else created: when this file was last published. */
  readonly published: string;
  readonly size?: number;
};

const resourceOf = (r: CkanResource): Resource | undefined =>
  typeof r.url === "string" && r.url !== ""
    ? { id: r.id ?? r.url, name: (r.name ?? "").trim() || r.url.split("/").pop() || r.url, url: r.url, published: r.last_modified ?? r.created ?? "", ...(typeof r.size === "number" ? { size: r.size } : {}) }
    : undefined;

export type Licence = { readonly title: string; readonly url?: string };

/** The trade register snapshot to load. */
export type OnrcSnapshot = {
  readonly dataset: string;
  readonly title: string;
  /** The date the snapshot is "until", YYYY-MM-DD, from its name; else when it was published. */
  readonly asOf: string;
  readonly licence: Licence;
  /** By file: FIRME, REPREZENTANTI_LEGALI, STARE_FIRMA, CAEN_AUTORIZAT, REPREZENTANTI_IF, SUCURSALE_ALTE_STATE_MEMBRE, N_STARE_FIRMA, N_CAEN. */
  readonly files: Readonly<Record<string, Resource>>;
  /** Changes whenever any file changes. */
  readonly fingerprint: string;
};

/** One year's statements as published: every candidate file per kind, newest first. */
export type MfYear = {
  readonly year: number;
  readonly kinds: Readonly<Record<string, readonly Resource[]>>;
};

export type MfCatalogue = {
  readonly years: readonly MfYear[];
  readonly licences: readonly Licence[];
  readonly fingerprint: string;
};

export const ONRC_FILES = ["FIRME", "REPREZENTANTI_LEGALI", "STARE_FIRMA", "CAEN_AUTORIZAT", "REPREZENTANTI_IF", "SUCURSALE_ALTE_STATE_MEMBRE"] as const;
export const ONRC_NOMENCLATURES = ["N_STARE_FIRMA", "N_CAEN"] as const;

/** "OD_FIRME.CSV" is FIRME; "N_CAEN.CSV" is N_CAEN. */
const onrcFileOf = (name: string): string => name.toUpperCase().replace(/\.CSV$/, "").replace(/^OD_/, "").trim();

/** "firme-04-11-2026" is 2026-11-04. */
export const dateOfDatasetName = (name: string): string | undefined => {
  const m = /(\d{2})-(\d{2})-(20\d{2})$/.exec(name);
  return m === null ? undefined : `${m[3]}-${m[2]}-${m[1]}`;
};

const fingerprintOf = (parts: readonly string[]): string => createHash("sha256").update([...parts].sort().join("\n")).digest("hex").slice(0, 16);

/**
 * A file's kind of filer, from its name: "WEB_UU_AN2025.txt" is UU,
 * "WEBASIG2015.csv" is ASIG, "WEB_Inst_de_credit_2023 - actualizat" is
 * INST_DE_CREDIT, and 2008 and 2009's "web_2008.txt", every company in one
 * file, is GENERAL. Undefined for files that are not statements.
 */
/** Each kind by its letters alone, as the names write it with or without underscores. */
const KINDS: Readonly<Record<string, string>> = {
  UU: "UU",
  BLBSSL: "BL_BS_SL",
  IR: "IR",
  ONG: "ONG",
  ASIG: "ASIG",
  BROK: "BROK",
  IFN: "IFN",
  INSTDECREDIT: "INST_DE_CREDIT",
  INSTCREDIT: "INST_DE_CREDIT",
  INSTITDECREDIT: "INST_DE_CREDIT",
  BANCI: "INST_DE_CREDIT",
  PENSII: "PENSII",
  SIF: "SIF",
  VM: "VM",
  VS: "VS",
  FONDGARANTARE: "FOND_GARANTARE",
  FONDGARANTARECREDITE: "FOND_GARANTARE",
  FG: "FOND_GARANTARE",
  IPIEME: "IP_IEME",
  GENERAL: "GENERAL",
};

export const kindOf = (name: string): string | undefined => {
  const letters = name
    .toUpperCase()
    .replace(/\.(TXT|CSV)$/, "")
    .replace(/[-\s]*ACTU?[A-Z]*IZAT$/, "")
    .replace(/[^A-Z]+/g, "");
  if (/TEST|DESCRIERE/.test(letters)) return undefined;
  const bare = letters.replace(/^IND/, "").replace(/^WEB/, "") || "GENERAL";
  // "WEB_an2012.txt" is 2012's every-company file, as "web_2008.txt" is 2008's.
  const known = KINDS[bare] ?? (bare.endsWith("AN") ? KINDS[bare.slice(0, -2) || "GENERAL"] : undefined);
  return known ?? bare;
};

/** The statement year a file is for: the year in its name, else the dataset's. */
export const yearOfFile = (name: string, datasetYear: number): number => {
  const m = /20\d\d/.exec(name);
  return m === null ? datasetYear : Number(m[0]);
};

const failureFor = (failure: HttpFailure): never => {
  const status = failure.kind === "transport" ? 0 : failure.status;
  return fail({ kind: "api", service: "data.gov.ro", status, message: failure.message });
};

export type CatalogueOptions = { readonly fetch?: typeof fetch; readonly base?: string; readonly http?: HttpRequest };

export type Catalogue = {
  readonly onrc: () => Promise<OnrcSnapshot>;
  readonly mf: () => Promise<MfCatalogue>;
};

export const makeCatalogue = ({ fetch: injected, base = DATA_GOV_BASE, http: given }: CatalogueOptions = {}): Catalogue => {
  const http =
    given ??
    makeHttp({
      service: "data.gov.ro",
      isRetryable: (status) => status === 429 || status >= 500,
      fail: failureFor,
      attempts: 3,
      timeoutMs: 60_000,
      headers: { "user-agent": USER_AGENT },
      fetch: injected ?? liveFetch,
    });
  const search = async (query: Readonly<Record<string, string | number>>): Promise<readonly CkanDataset[]> => {
    const answer = await http<CkanSearch>(`${base}/api/3/action/package_search`, { query });
    return (answer.success === true ? answer.result?.results : undefined) ?? fail(drift("data.gov.ro's package_search answered without a result list"));
  };

  return {
    onrc: async () => {
      const datasets = await search({ fq: "organization:onrc", rows: 50, sort: "metadata_created desc" });
      const files = (d: CkanDataset): Map<string, Resource> => {
        const out = new Map<string, Resource>();
        for (const r of d.resources ?? []) {
          const resource = resourceOf(r);
          if (resource !== undefined) out.set(onrcFileOf(resource.name), resource);
        }
        return out;
      };
      const snapshot = datasets.find((d) => files(d).has("FIRME") && files(d).has("REPREZENTANTI_LEGALI"));
      if (snapshot === undefined) return fail(drift("data.gov.ro holds no ONRC dataset with OD_FIRME and OD_REPREZENTANTI_LEGALI"));
      const nomenclature = datasets.find((d) => files(d).has("N_STARE_FIRMA") && files(d).has("N_CAEN"));
      if (nomenclature === undefined) return fail(drift("data.gov.ro holds no ONRC dataset with N_STARE_FIRMA and N_CAEN"));
      const own = files(snapshot);
      const codes = files(nomenclature);
      const chosen: Record<string, Resource> = {};
      for (const name of ONRC_FILES) {
        const r = own.get(name);
        if (r !== undefined) chosen[name] = r;
      }
      for (const name of ONRC_NOMENCLATURES) chosen[name] = codes.get(name)!;
      const name = snapshot.name ?? "";
      return {
        dataset: name,
        title: snapshot.title ?? name,
        asOf: dateOfDatasetName(name) ?? (snapshot.metadata_created ?? "").slice(0, 10),
        licence: { title: snapshot.license_title ?? "see the dataset", ...(snapshot.license_url ? { url: snapshot.license_url } : {}) },
        files: chosen,
        fingerprint: fingerprintOf([name, ...Object.entries(chosen).map(([k, r]) => `${k} ${r.id} ${r.published} ${r.size ?? ""}`)]),
      };
    },
    mf: async () => {
      const datasets = (await search({ fq: "organization:mfp", q: "situatii_financiare", rows: 200 })).filter((d) => /^situatii_financiare_?20\d\d/.test(d.name ?? ""));
      if (datasets.length === 0) return fail(drift("data.gov.ro holds no Ministry of Finance dataset named situatii_financiare_<year>"));
      const byYear = new Map<number, Map<string, Resource[]>>();
      const parts: string[] = [];
      const licences = new Map<string, Licence>();
      for (const d of datasets) {
        const datasetYear = Number(/20\d\d/.exec(d.name ?? "")![0]);
        if (d.license_title) licences.set(d.license_title, { title: d.license_title, ...(d.license_url ? { url: d.license_url } : {}) });
        for (const r of d.resources ?? []) {
          const resource = resourceOf(r);
          if (resource === undefined) continue;
          const kind = kindOf(resource.name);
          if (kind === undefined) continue;
          const year = yearOfFile(resource.name, datasetYear);
          parts.push(`${resource.id} ${resource.published} ${resource.size ?? ""}`);
          const kinds = byYear.get(year) ?? new Map<string, Resource[]>();
          byYear.set(year, kinds);
          kinds.set(kind, [...(kinds.get(kind) ?? []), resource]);
        }
      }
      const years = [...byYear.entries()]
        .sort(([a], [b]) => a - b)
        .map(([year, kinds]) => ({
          year,
          kinds: Object.fromEntries([...kinds.entries()].map(([k, rs]) => [k, [...rs].sort((a, b) => b.published.localeCompare(a.published) || (b.size ?? 0) - (a.size ?? 0))])),
        }));
      return { years, licences: [...licences.values()], fingerprint: fingerprintOf(parts) };
    },
  };
};

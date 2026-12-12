import type { AnafPort, BalanceSheet, Deps, VatRecord } from "./app/ports.js";
import { company, findCaen, findPeople, financials, health, searchCompanies, today, vatLookup } from "./app/usecases/companies.js";
import { dayOf, TIME_ZONE } from "./domain/calendar.js";
import { asAppError, type AppError, fail, inputError, remedyFor } from "./domain/errors.js";
import { type AnafOptions, makeAnaf } from "./infra/anaf.js";
import { type BuildRunner, makeChildRunner } from "./infra/build/child.js";
import { type CatalogueOptions, makeCatalogue } from "./infra/catalogue.js";
import { makeData } from "./infra/data.js";
import { type Download, makeDownload } from "./infra/files.js";
import { makeRegistry } from "./infra/registry.js";

/**
 * The server's data and rules as a library, for a program that wants Romanian
 * company data without running an MCP server. This is a second composition
 * root beside `composition.ts`, with one difference: it reads no environment
 * and holds nothing global. Everything a client needs is an option, every call
 * works on the client it was made on, and two clients with different state
 * directories live side by side in one process.
 *
 * Failures are the server's tagged objects, thrown as they are: tell them
 * apart with `asAppError` (its `kind` is `input`, `not_found`, `not_ready`,
 * `api` or `drift`) and say what to do about one with `remedyFor`.
 */

export { asAppError, remedyFor };
export type { AnafOptions, AnafPort, AppError, BalanceSheet, BuildRunner, CatalogueOptions, Download, VatRecord };

/** What a client is built from. Only `stateDir` is required. */
export type CompaniesOptions = {
  /** Where the register and statements are kept (`onrc.sqlite`, `mf.sqlite`, and a `work/` directory during a rebuild). Created when first needed; about 10 GB of room. */
  readonly stateDir: string;
  /** The clock, epoch milliseconds. Default `Date.now`. It dates "today" for VAT and every `fetchedAt`. */
  readonly now?: () => number;
  /** The fetch for data.gov.ro and ANAF alike, for a proxy, a test or an egress policy. Default: the global fetch, looked up at each call. */
  readonly fetch?: typeof fetch;
  /** ANAF's services: its own `fetch` (wins over the shared one), `base` and `sleep` (the pacing between requests). */
  readonly anaf?: AnafOptions;
  /** data.gov.ro's catalogue: its own `fetch` (wins over the shared one) and `base`. */
  readonly catalogue?: CatalogueOptions;
  /** How a data file is downloaded to a path. Default: streamed through `fetch`, three tries. */
  readonly download?: Download;
  /** How a build runs. Default: a child process of this package's own compiled code, started with `buildEnv`. A bundled program passes its own. */
  readonly runBuild?: BuildRunner;
  /** The environment of the default build child, and nothing more: no variable is inherited from this process. Default: empty. */
  readonly buildEnv?: NodeJS.ProcessEnv;
  /** Whether `start` repeats the look at data.gov.ro every six hours (the default) or looks once. */
  readonly refresh?: boolean;
};

const sharing = <T extends { readonly fetch?: typeof fetch }>(own: T | undefined, shared: typeof fetch | undefined): T => ({ ...(shared !== undefined ? { fetch: shared } : {}), ...own }) as T;

export type VatOptions = Pick<CompaniesOptions, "now" | "fetch" | "anaf">;

/** ANAF's VAT registry on a day: the records, the codes it does not know, and when it was read. */
export type VatLookup = {
  /** The day the registry was asked about, YYYY-MM-DD. */
  readonly day: string;
  /** Epoch milliseconds, from the client's `now`, taken when ANAF's answer arrived. */
  readonly fetchedAt: number;
  readonly found: readonly VatRecord[];
  /** Fiscal codes ANAF has no record of on that day. */
  readonly notFound: readonly number[];
};

const anafOf = ({ fetch: shared, anaf }: VatOptions): AnafPort => makeAnaf(sharing(anaf, shared));

const codesOf = (cuis: readonly (string | number)[]): readonly string[] => cuis.map(String);

/**
 * A VAT lookup that needs no state directory and no open data: only ANAF.
 * It keeps ANAF's pace (one request a second) across the calls made on it,
 * which `lookupVat` cannot, since it builds a lookup for each call.
 */
export const makeVatLookup = (options: VatOptions = {}): ((cuis: readonly (string | number)[], day: string) => Promise<VatLookup>) => {
  const deps = { anaf: anafOf(options), now: options.now ?? Date.now };
  return async (cuis, day) => vatLookup(deps, { cuis: codesOf(cuis), day: dayOf(day) });
};

/**
 * ANAF's VAT payer registry for fiscal codes (with or without "RO", a number
 * or text), on a day (YYYY-MM-DD), read live. A code whose control digit is
 * wrong is refused before anything is asked.
 */
export const lookupVat = (cuis: readonly (string | number)[], day: string, options: VatOptions = {}): Promise<VatLookup> => makeVatLookup(options)(cuis, day);

/** A company, as the `company` tool answers it. */
export type CompanyView = Awaited<ReturnType<typeof company>>;
/** A company's statements year by year, as the `financials` tool answers it. */
export type FinancialsView = Awaited<ReturnType<typeof financials>>;
/** A page of companies, as the `search_companies` tool answers it. */
export type CompanySearch = Awaited<ReturnType<typeof searchCompanies>>;
/** A page of people and the companies they run, as the `find_person` tool answers it. */
export type PersonSearch = Awaited<ReturnType<typeof findPeople>>;
/** CAEN classes, as the `find_caen` tool answers it. */
export type CaenSearch = Awaited<ReturnType<typeof findCaen>>;
/** What data is loaded and what is being built, as the `health` tool answers it. */
export type DataHealth = Awaited<ReturnType<typeof health>>;

export type SearchQuery = {
  /** Words of the name; every word must appear, diacritics ignored, the last may be a prefix. */
  readonly name?: string;
  /** A four-digit CAEN class. */
  readonly caen?: string;
  /** Whether `caen` is the main activity (the newest statement's) or any authorised one. Default `main`. */
  readonly activity?: "main" | "authorised";
  readonly county?: string;
  /** A locality or the start of one. */
  readonly locality?: string;
  /** SRL, SA, PFA, II, IF, SNC, RA... */
  readonly legalForm?: string;
  readonly includeDeregistered?: boolean;
  /** 1 to 100, default 20. */
  readonly limit?: number;
  readonly offset?: number;
};

export type PersonQuery = {
  readonly name: string;
  readonly role?: string;
  readonly county?: string;
  /** 1 to 100, default 30. */
  readonly limit?: number;
  readonly offset?: number;
};

/** A company named by its fiscal code (with or without "RO") or its trade register number, in either form. */
export type CompanyRef = string | number;

/** A client over one state directory. */
export type CompaniesClient = {
  /** One company by fiscal code or register number. `live` (default true) asks ANAF for today's VAT status and a newer balance sheet. */
  readonly company: (ref: CompanyRef, options?: { readonly live?: boolean }) => Promise<CompanyView>;
  /** A company's statements since 2008 with the change against the year before. `detail` adds every indicator. */
  readonly financials: (ref: CompanyRef, options?: { readonly live?: boolean; readonly detail?: boolean }) => Promise<FinancialsView>;
  readonly searchCompanies: (query: SearchQuery) => Promise<CompanySearch>;
  readonly findPerson: (query: PersonQuery) => Promise<PersonSearch>;
  /** CAEN classes by words or by four digits, in Rev. 2 and Rev. 3. */
  readonly findCaen: (query: string, options?: { readonly limit?: number }) => Promise<CaenSearch>;
  /** ANAF's VAT registry, live, on `date` (default today in Bucharest). */
  readonly vatStatus: (cuis: readonly (string | number)[], options?: { readonly date?: string }) => Promise<VatLookup>;
  /** What is loaded, its dates and licences, and a rebuild under way. Reads only; starts nothing. */
  readonly health: () => Promise<DataHealth>;
  /** Starts the schedule: a look at data.gov.ro now, then every six hours unless `refresh` is false. Nothing starts by itself. */
  readonly start: () => void;
  /** Looks at data.gov.ro now and waits until any rebuild is done. */
  readonly refreshNow: () => Promise<void>;
  /**
   * Ends the schedule and closes the database; the client answers nothing
   * after it. A download already running is not interrupted: it ends in the
   * background and its result is dropped.
   */
  readonly stop: () => void;
};

const bounded = (name: string, value: number | undefined, fallback: number, min: number, max: number): number => {
  const n = value ?? fallback;
  return Number.isInteger(n) && n >= min && n <= max ? n : fail(inputError(`${name} must be a whole number from ${min} to ${max}`));
};

/**
 * Builds a client. Nothing touches the network or the disk until `start` or
 * `refreshNow`; a state directory that already holds the built files answers
 * at once.
 */
export const makeCompaniesClient = (options: CompaniesOptions): CompaniesClient => {
  if (typeof options.stateDir !== "string" || options.stateDir.trim() === "") return fail(inputError("stateDir is required: the directory the register and statements are kept in"));
  const now = options.now ?? Date.now;
  const download = options.download ?? (options.fetch !== undefined ? makeDownload(options.fetch) : makeDownload());
  const data = makeData({
    stateDir: options.stateDir,
    catalogue: makeCatalogue(sharing(options.catalogue, options.fetch)),
    download,
    runBuild: options.runBuild ?? makeChildRunner(options.buildEnv ?? {}),
    now,
    ...(options.refresh !== undefined ? { refresh: options.refresh } : {}),
  });
  const deps: Deps = { data, anaf: anafOf(options), now, timeZone: TIME_ZONE };
  const registry = makeRegistry(data);
  return {
    company: (ref, o = {}) => company(deps, registry, { company: String(ref), live: o.live ?? true }),
    financials: (ref, o = {}) => financials(deps, registry, { company: String(ref), live: o.live ?? true, detail: o.detail ?? false }),
    searchCompanies: async (q) => {
      const limit = bounded("limit", q.limit, 20, 1, 100);
      const offset = bounded("offset", q.offset, 0, 0, 10_000);
      return searchCompanies(deps, registry, {
        ...(q.name !== undefined ? { name: q.name } : {}),
        ...(q.caen !== undefined ? { caen: q.caen } : {}),
        activity: q.activity ?? "main",
        ...(q.county !== undefined ? { county: q.county } : {}),
        ...(q.locality !== undefined ? { locality: q.locality } : {}),
        ...(q.legalForm !== undefined ? { legal_form: q.legalForm } : {}),
        include_deregistered: q.includeDeregistered ?? false,
        limit,
        offset,
      });
    },
    findPerson: async (q) => {
      const limit = bounded("limit", q.limit, 30, 1, 100);
      const offset = bounded("offset", q.offset, 0, 0, 10_000);
      return findPeople(deps, registry, { name: q.name, ...(q.role !== undefined ? { role: q.role } : {}), ...(q.county !== undefined ? { county: q.county } : {}), limit, offset });
    },
    findCaen: async (query, o = {}) => findCaen(deps, registry, { query, limit: bounded("limit", o.limit, 15, 1, 50) }),
    vatStatus: async (cuis, o = {}) => vatLookup(deps, { cuis: codesOf(cuis), day: dayOf(o.date ?? today(deps)) }),
    health: async () => health(deps, registry),
    start: () => data.start(),
    refreshNow: () => data.refreshNow(),
    stop: () => data.stop(),
  };
};

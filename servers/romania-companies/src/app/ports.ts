import type { SqlPort } from "../infra/sql/port.js";

/**
 * What the use cases need from the world: the open data kept on disk (the
 * register snapshot and the financial statements) and ANAF's live services.
 */

/** One open-data source's state, for health. */
export type SourceStatus = {
  readonly loaded: boolean;
  /** What the loaded file says about itself: dataset, as_of, built_at, counts, licence. */
  readonly meta?: Readonly<Record<string, string>>;
  /** Epoch ms of the last look at data.gov.ro's catalogue. */
  readonly checkedAt?: number;
  /** Why the last refresh failed; the loaded file, if any, still answers. */
  readonly error?: string;
  /** A rebuild under way. */
  readonly building?: { readonly stage: string; readonly rows: number; readonly since: number };
};

export type DataPort = {
  /** Starts the schedule: the first look at the catalogue now, then every six hours. */
  readonly start: () => void;
  /** Looks for new data now and waits for any rebuild (tests, scripts). */
  readonly refreshNow: () => Promise<void>;
  readonly has: (source: "onrc" | "mf") => boolean;
  readonly status: () => Promise<{ readonly onrc: SourceStatus; readonly mf: SourceStatus }>;
  readonly stop: () => void;
  /** Where the queries run: the two files attached side by side, or one D1 database. */
  readonly sql: SqlPort;
};

/** A company in ANAF's VAT registry, today or on the day asked. */
export type VatRecord = {
  readonly cui: number;
  readonly name: string;
  readonly registration?: string;
  readonly caen?: string;
  readonly legalForm?: string;
  /** ANAF's words, "INREGISTRAT din data 29.08.2006". */
  readonly registrationState?: string;
  readonly taxOffice?: string;
  readonly registeredOffice?: string;
  readonly fiscalAddress?: string;
  readonly vatPayer: boolean;
  readonly vatPeriods: readonly { readonly from?: string; readonly to?: string; readonly note?: string }[];
  readonly vatOnCollection: boolean;
  readonly splitVat: boolean;
  readonly inactive: boolean;
  readonly inactiveSince?: string;
  readonly deregisteredOn?: string;
  readonly eFactura: boolean;
  readonly eFacturaSince?: string;
};

/** One year's statement as ANAF's balance-sheet service returns it. */
export type BalanceSheet = {
  readonly year: number;
  readonly caen?: string;
  readonly caenName?: string;
  readonly values: readonly { readonly code: string; readonly label: string; readonly value: string }[];
};

export type AnafPort = {
  /** Registry records for up to a few hundred codes, on a day (YYYY-MM-DD). */
  readonly vat: (cuis: readonly number[], day: string) => Promise<{ readonly found: readonly VatRecord[]; readonly notFound: readonly number[] }>;
  /** One company's statement for one year; undefined when ANAF has none. */
  readonly balanceSheet: (cui: number, year: number) => Promise<BalanceSheet | undefined>;
};

export type Deps = {
  readonly data: DataPort;
  readonly anaf: AnafPort;
  readonly now: () => number;
  /** Romania's calendar. */
  readonly timeZone: string;
};

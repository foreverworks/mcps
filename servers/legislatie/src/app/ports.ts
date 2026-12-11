import type { ActSummary } from "../domain/types.js";

/** What the portal's SOAP search takes. At least one of the fields is set. */
export type SearchQuery = {
  /** Words of the title. */
  readonly title?: string;
  /** Words of the text. */
  readonly text?: string;
  /** The act's number. */
  readonly number?: string;
  /** The year to search from: the portal takes it as a lower bound, so acts of later years come back too. */
  readonly year?: number;
  /** The page, from 0 (the portal itself counts from 1; the client adds one); at most 10 acts a page. */
  readonly page: number;
};

/** One page of the portal, as fetched. */
export type FetchedPage = {
  readonly docId: number;
  readonly html: string;
  /** When it was fetched, epoch milliseconds. */
  readonly fetchedAt: number;
};

/** The Portal Legislativ (legislatie.just.ro). */
export type PortalPort = {
  /** The SOAP search: acts matching the query, without their text. */
  readonly search: (query: SearchQuery) => Promise<readonly ActSummary[]>;
  /** The page of one document id, as the portal serves it now. Not cached here. */
  readonly page: (docId: number) => Promise<FetchedPage>;
  /** A cheap check that the SOAP service answers: it issues a token. */
  readonly ping: () => Promise<void>;
};

export type Deps = {
  readonly portal: PortalPort;
  readonly now: () => number;
  /** How long a parsed page is served before it is fetched again, milliseconds. */
  readonly freshMs: number;
  /** How many parsed pages are kept at once (a code's page is several MB). */
  readonly keep: number;
};

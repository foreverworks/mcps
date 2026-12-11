/**
 * The network, and nothing else, replaced: a PortalPort whose pages are the
 * captured portal pages in test/fixtures and whose search answers are the
 * captured SOAP answers. Everything above it (the page parser, the document
 * cache, the domain rules, the use cases, the MCP surface) is the real code.
 */
import { readFileSync } from "node:fs";

import type { Deps, PortalPort, SearchQuery } from "../src/app/ports.js";
import { type AppError, fail, notFound } from "../src/domain/errors.js";
import type { ActSummary } from "../src/domain/types.js";
import { parseSearch } from "../src/infra/soap.js";
import { fixtureHtml } from "./support.js";

export const FETCHED = Date.UTC(2026, 11, 11, 9, 30, 0);

/**
 * The fixture each document id is served from. The Codul fiscal's base id
 * (171282) serves its latest consolidation, which is the captured page of
 * 315385: the same text under the base id, as the live portal does. Any other id
 * is a document the portal does not have.
 */
export const PAGES: Readonly<Record<number, string>> = {
  171282: "cod-fiscal-315385",
  315385: "cod-fiscal-315385",
  314311: "cod-fiscal-314311",
  130143: "cod-civil-130143",
  109855: "cod-penal-109855",
  120611: "cod-procedura-penala-120611",
  170007: "cod-procedura-fiscala-170007",
  128647: "cod-muncii-128647",
  109879: "decret-109879",
  174823: "norme-cod-fiscal-174823",
  305726: "norme-buget-305726",
};

/** The Codul fiscal's base id: the act most tests read. */
export const FISCAL = 171282;
/** The Codul civil: its base page is itself the newest consolidation. */
export const CIVIL = 130143;
/** A decree the portal never consolidated. */
export const DECREE = 109879;
/** The Normele metodologice of the Codul fiscal: numbered points, no article. */
export const NORMS = 174823;
/** Norms numbered by chapter ("1.1.") with lettered groups of points. */
export const BUDGET_NORMS = 305726;

const xml = (name: string): string => readFileSync(new URL(`./fixtures/${name}.xml`, import.meta.url), "utf8");

/** What the portal's search answered for "227/2015" (a full page of ten) and for "codul civil". */
export const SEARCH_227: readonly ActSummary[] = parseSearch(xml("search-227-2015"));
export const SEARCH_CIVIL: readonly ActSummary[] = parseSearch(xml("search-codul-civil"));

const cannedSearch = (query: SearchQuery): readonly ActSummary[] => {
  if (query.number === "227" || query.year === 2015) return SEARCH_227;
  if (query.title?.toLowerCase().includes("civil") === true) return SEARCH_CIVIL;
  return parseSearch(xml("search-empty"));
};

export type FakePortal = PortalPort & {
  /** The document ids fetched, in order. */
  readonly fetched: number[];
  readonly searched: SearchQuery[];
  failPing: (error: AppError) => void;
};

export const fakePortal = (search: (query: SearchQuery) => readonly ActSummary[] = cannedSearch): FakePortal => {
  const fetched: number[] = [];
  const searched: SearchQuery[] = [];
  let pingFails: AppError | undefined;
  return {
    fetched,
    searched,
    failPing: (error) => {
      pingFails = error;
    },
    search: async (query) => {
      searched.push(query);
      return search(query);
    },
    page: async (docId) => {
      fetched.push(docId);
      const name = PAGES[docId];
      if (name === undefined) return fail(notFound(`the portal has no document ${docId}`));
      return { docId, html: fixtureHtml(name), fetchedAt: FETCHED };
    },
    ping: async () => {
      if (pingFails !== undefined) fail(pingFails);
    },
  };
};

export const depsOf = (portal: PortalPort = fakePortal(), now: () => number = () => FETCHED): Deps => ({ portal, now, freshMs: 6 * 3_600_000, keep: 6 });

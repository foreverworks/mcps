import { pageUrl, resolveAct } from "../domain/acts.js";
import { asAppError } from "../domain/errors.js";
import { parseDocument } from "../domain/page.js";
import type { LegalDocument, Version } from "../domain/types.js";
import type { Deps } from "./ports.js";

/** A form of an act, and when it was last the portal's: the moment its page was fetched (epoch ms). */
export type Read = {
  readonly doc: LegalDocument;
  readonly fetchedAt: number;
  /** What a reader of this form must be told with every answer from it: what it may lack. */
  readonly note?: string | undefined;
  /** What a reader of its outline must be told besides. */
  readonly outlineNote?: string | undefined;
  /** Changes when the source corrects this form's text without a new consolidation, for a source that can tell. */
  readonly edition?: string | undefined;
  /** What the source did not record of this form, so that an empty preamble or no text between points says nothing of the act. */
  readonly unrecorded?: readonly Unrecorded[] | undefined;
};

/** A part of an act a source may not record: the preamble, and the passages that are no article, point or annex. */
export type Unrecorded = "preamble" | "passages";

/** How long an id the portal does not have is remembered as missing, milliseconds: finding out costs the portal's whole retry round, some 11 seconds. */
export const NOT_FOUND_KEPT_MS = 10 * 60_000;
/** How many missing ids are remembered at once. */
const MISSING_KEPT = 100;

/**
 * What choosing a consolidation takes: the act's id and title, and every consolidation of it. `read` when finding them
 * out read the act's page whole. `undated`: what the source says of the texts it holds that are not among the versions,
 * because it cannot tell they were in force from their day; it is said with every refusal by date.
 */
export type Listing = { readonly act: Pick<LegalDocument, "docId" | "title" | "versions">; readonly read?: Read; readonly undated?: string | undefined };

type ReadOptions = { readonly fresh?: boolean };

/** What a source of documents says in its own words, where the use cases cannot know whose list or text they answer from. */
export type SourceWords = {
  /** `date` is later than every consolidation: the newest is `newest`. */
  readonly afterNewest: (newest: string) => string;
  /** The act has no consolidation to choose by date. */
  readonly neverConsolidated: (act: Listing["act"], date: string) => string;
  /** `date` is before the act's earliest consolidation. */
  readonly beforeEarliest: (act: Listing["act"], date: string, earliest: Version) => string;
};

/** Where the acts come from: the live portal (makeDocuments), or a copy of it (infra/heldDocuments.ts). */
export type Documents = {
  /** The document id a caller's words for an act name; fails when they name none. */
  readonly resolve: (act: string) => Promise<number>;
  /** The consolidations of the act a document id is of. */
  readonly listing: (docId: number, options?: ReadOptions) => Promise<Listing>;
  /** One consolidation of a listed act. */
  readonly at: (listing: Listing, version: Version, options?: ReadOptions) => Promise<Read>;
  readonly words: SourceWords;
  /**
   * The parsed page of `docId`: from the cache while fresher than deps.freshMs, unless `fresh`; concurrent reads of one id share one fetch.
   * An id the portal does not have answers not_found from memory for NOT_FOUND_KEPT_MS, `fresh` reads excepted. A `fresh` read whose fetch fails rejects: it asked for the portal's page of now, so it is never answered from the kept copy.
   */
  readonly read: (docId: number, options?: ReadOptions) => Promise<Read>;
};

/** The portal as a source of documents, given how it reads one page: a document id is a page, and so is each consolidation. */
export const portalDocuments = (read: Documents["read"]): Documents => ({
  words: PORTAL_WORDS,
  resolve: async (act) => resolveAct(act),
  listing: async (docId, options) => {
    const base = await read(docId, options);
    return { act: base.doc, read: base };
  },
  at: async ({ act, read: base }, version, options) => (base !== undefined && version.docId === act.docId ? base : read(version.docId, options)),
  read,
});

const PORTAL_WORDS: SourceWords = {
  afterNewest: (newest) => `The portal's newest consolidation is dated ${newest}; amendments published since may not be in it yet.`,
  neverConsolidated: ({ title, docId }, date) =>
    `The portal lists no consolidation of "${title}", so there is no form of it as of ${date}. Read it without as_of (the page of document ${docId}, ${pageUrl(docId)}, is the form the portal serves now).`,
  beforeEarliest: ({ title }, date, { consolidatedOn, docId }) =>
    `${date} is earlier than every consolidation the portal lists for "${title}": the earliest is ${consolidatedOn}, document ${docId} (${pageUrl(docId)}), the oldest form the portal serves. Use as_of ${consolidatedOn} or later; the portal has nothing older to read.`,
};

/**
 * Parsed pages kept by document id. A page is several MB and its parse is the
 * costly step, so what is kept is the parse, at most `deps.keep` of them, the
 * one read longest ago dropped first. A page is served while it is younger than
 * `deps.freshMs` (counted from when it was fetched, however often it is read).
 * Reads of an id already being fetched wait for that fetch, `fresh` ones too:
 * it started a moment ago, so what it brings is as fresh as a new fetch. A
 * fetch or a parse that fails is not kept, and the next read tries again, except
 * that a not_found is remembered for NOT_FOUND_KEPT_MS.
 *
 * `parse` is a parameter so a test can stand in for the page parser.
 */
export const makeDocuments = (deps: Deps, parse: (html: string, docId: number) => LegalDocument = parseDocument): Documents => {
  const capacity = Math.max(1, Math.floor(deps.keep));
  /** Insertion order is recency: a read moves its entry to the end, the first is the one to drop. */
  const kept = new Map<number, Read>();
  const fetching = new Map<number, Promise<Read>>();
  /** Ids the portal answered not_found for, with when and what it said, oldest first. */
  const missing = new Map<number, { readonly at: number; readonly error: unknown }>();

  const fetchAndParse = async (docId: number): Promise<Read> => {
    const page = await deps.portal.page(docId);
    return { doc: parse(page.html, docId), fetchedAt: page.fetchedAt };
  };

  const remember = (docId: number, read: Read): void => {
    kept.delete(docId);
    kept.set(docId, read);
    while (kept.size > capacity) {
      const oldest = kept.keys().next();
      if (oldest.done) break;
      kept.delete(oldest.value);
    }
  };

  return portalDocuments((docId, { fresh = false } = {}) => {
    const gone = missing.get(docId);
    if (gone !== undefined && !fresh) {
      if (deps.now() - gone.at < NOT_FOUND_KEPT_MS) return Promise.reject(gone.error);
      missing.delete(docId);
    }
    const hit = kept.get(docId);
    if (hit !== undefined && !fresh && deps.now() - hit.fetchedAt < deps.freshMs) {
      kept.delete(docId);
      kept.set(docId, hit);
      return Promise.resolve(hit);
    }
    const running = fetching.get(docId);
    if (running !== undefined) return running;
    const started = fetchAndParse(docId).then(
      (read) => {
        fetching.delete(docId);
        missing.delete(docId);
        remember(docId, read);
        return read;
      },
      (thrown: unknown) => {
        fetching.delete(docId);
        if (asAppError(thrown)?.kind === "not_found") {
          missing.delete(docId);
          missing.set(docId, { at: deps.now(), error: thrown });
          while (missing.size > MISSING_KEPT) {
            const oldest = missing.keys().next();
            if (oldest.done) break;
            missing.delete(oldest.value);
          }
        }
        throw thrown;
      },
    );
    fetching.set(docId, started);
    return started;
  });
};

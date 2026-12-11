import { asAppError } from "../domain/errors.js";
import { parseDocument } from "../domain/page.js";
import type { LegalDocument } from "../domain/types.js";
import type { Deps } from "./ports.js";

/** A parsed form of an act, and when its page was fetched (epoch ms). */
export type Read = { readonly doc: LegalDocument; readonly fetchedAt: number };

/** How long an id the portal does not have is remembered as missing, milliseconds: finding out costs the portal's whole retry round, some 11 seconds. */
export const NOT_FOUND_KEPT_MS = 10 * 60_000;
/** How many missing ids are remembered at once. */
const MISSING_KEPT = 100;

export type Documents = {
  /**
   * The parsed page of `docId`: from the cache while fresher than deps.freshMs, unless `fresh`; concurrent reads of one id share one fetch.
   * An id the portal does not have answers not_found from memory for NOT_FOUND_KEPT_MS, `fresh` reads excepted. A `fresh` read whose fetch fails rejects: it asked for the portal's page of now, so it is never answered from the kept copy.
   */
  readonly read: (docId: number, options?: { readonly fresh?: boolean }) => Promise<Read>;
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

  return {
    read: (docId, { fresh = false } = {}) => {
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
    },
  };
};

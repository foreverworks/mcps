import { parseDocument } from "../domain/page.js";
import type { LegalDocument } from "../domain/types.js";
import type { Deps } from "./ports.js";

/** A parsed form of an act, and when its page was fetched (epoch ms). */
export type Read = { readonly doc: LegalDocument; readonly fetchedAt: number };

export type Documents = {
  /** The parsed page of `docId`: from the cache while fresher than deps.freshMs, unless `fresh`; concurrent reads of one id share one fetch. */
  readonly read: (docId: number, options?: { readonly fresh?: boolean }) => Promise<Read>;
};

/**
 * Parsed pages kept by document id. A page is several MB and its parse is the
 * costly step, so what is kept is the parse, at most `deps.keep` of them, the
 * one read longest ago dropped first. A page is served while it is younger than
 * `deps.freshMs` (counted from when it was fetched, however often it is read).
 * Reads of an id already being fetched wait for that fetch, `fresh` ones too:
 * it started a moment ago, so what it brings is as fresh as a new fetch. A
 * fetch or a parse that fails is not kept, and the next read tries again.
 *
 * `parse` is a parameter so a test can stand in for the page parser.
 */
export const makeDocuments = (deps: Deps, parse: (html: string, docId: number) => LegalDocument = parseDocument): Documents => {
  const capacity = Math.max(1, Math.floor(deps.keep));
  /** Insertion order is recency: a read moves its entry to the end, the first is the one to drop. */
  const kept = new Map<number, Read>();
  const fetching = new Map<number, Promise<Read>>();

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
          remember(docId, read);
          return read;
        },
        (thrown: unknown) => {
          fetching.delete(docId);
          throw thrown;
        },
      );
      fetching.set(docId, started);
      return started;
    },
  };
};

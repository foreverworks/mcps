// CONTRACT STUB, owned by the parser slice: keep every exported name and signature.
import type { LegalDocument } from "./types.js";

/** One article that matches, with a short excerpt around the first match. */
export type Hit = { readonly number: string; readonly label: string; readonly heading: string; readonly path: readonly string[]; readonly excerpt: string; readonly score: number };

/** Text folded for matching: lower case, diacritics removed (ş and ș, ţ and ț alike), whitespace collapsed. */
export const fold = (text: string): string => {
  void text;
  throw new Error("not implemented");
};

/** The articles holding every word of the query (folded), best first, at most `limit`. */
export const searchDocument = (doc: LegalDocument, query: string, limit: number): readonly Hit[] => {
  void doc;
  void query;
  void limit;
  throw new Error("not implemented");
};

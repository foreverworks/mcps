// CONTRACT STUB, owned by the portal slice: keep every exported name and signature.
import type { LegalDocument } from "../domain/types.js";
import type { Deps } from "./ports.js";

/** A parsed form of an act, and when its page was fetched (epoch ms). */
export type Read = { readonly doc: LegalDocument; readonly fetchedAt: number };

export type Documents = {
  /** The parsed page of `docId`: from the cache while fresher than deps.freshMs, unless `fresh`; concurrent reads of one id share one fetch. */
  readonly read: (docId: number, options?: { readonly fresh?: boolean }) => Promise<Read>;
};

export const makeDocuments = (deps: Deps): Documents => {
  void deps;
  throw new Error("not implemented");
};

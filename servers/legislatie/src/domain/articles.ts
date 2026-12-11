// CONTRACT STUB, owned by the parser slice: keep every exported name and signature.
import type { Article, LegalDocument } from "./types.js";

/** One request item: one article, or a range taken by position ("38-39"). */
export type ArticleWanted = { readonly kind: "one"; readonly number: string } | { readonly kind: "range"; readonly from: string; readonly to: string };
export type ArticleSpec = readonly ArticleWanted[];

/** One article answered, whether it was asked for (false: a neighbour), and whether its text was cut at the character limit. */
export type Picked = { readonly article: Article; readonly requested: boolean; readonly cut: boolean };

export type Selection = {
  readonly picked: readonly Picked[];
  /** Requested numbers the act does not have, canonical. */
  readonly missing: readonly string[];
  /** True when a limit stopped the selection before every requested article. */
  readonly truncated: boolean;
};

export type SelectionLimits = { readonly neighbours: boolean; readonly maxArticles: number; readonly maxChars: number };

/** The canonical number in any way people write one ("6^1", "6¹", "art. 6 ^ 1", "Articolul 6^1"); undefined when it is not one. */
export const articleNumber = (raw: string): string | undefined => {
  void raw;
  throw new Error("not implemented");
};

/** "38-39, 582, 6^1" as a spec; fails with an input error on anything else. */
export const parseArticleSpec = (spec: string): ArticleSpec => {
  void spec;
  throw new Error("not implemented");
};

/** The articles a spec asks for, in document order, within the limits. */
export const selectArticles = (doc: LegalDocument, spec: ArticleSpec, limits: SelectionLimits): Selection => {
  void doc;
  void spec;
  void limits;
  throw new Error("not implemented");
};

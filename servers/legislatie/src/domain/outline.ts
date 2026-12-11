import type { Article, Division } from "./types.js";

/** The outline as far as a call can carry: the whole of it, or its shallower divisions, or its first ones. */
export type OutlineCut =
  | { readonly kind: "whole"; readonly items: readonly Division[] }
  /** Every division down to nesting depth `depth`, in document order. */
  | { readonly kind: "depth"; readonly items: readonly Division[]; readonly depth: number }
  /** The first divisions: no depth fits (an act with hundreds of annexes). */
  | { readonly kind: "first"; readonly items: readonly Division[] };

/**
 * At most `max` divisions, keeping the deepest level that still fits whole: a
 * code's books, titles and chapters tell a reader more than the first two
 * hundred sections of its first book.
 */
export const cutOutline = (outline: readonly Division[], max: number): OutlineCut => {
  if (outline.length <= max) return { kind: "whole", items: outline };
  const deepest = outline.reduce((most, division) => Math.max(most, division.depth), 0);
  for (let depth = deepest - 1; depth >= 0; depth--) {
    const items = outline.filter((division) => division.depth <= depth);
    if (items.length <= max) return { kind: "depth", items, depth };
  }
  return { kind: "first", items: outline.slice(0, max) };
};

/**
 * What to ask for next, as an article spec: the articles of `wanted` (in
 * document order) that are not in `done`, with neighbours in the act joined
 * into ranges ("26-50, 77"). At most `maxGroups` groups; undefined when
 * nothing is left.
 */
export const remainingSpec = (wanted: readonly Article[], done: ReadonlySet<string>, maxGroups: number): string | undefined => {
  const left = wanted.filter((article) => !done.has(article.number));
  const groups: { from: Article; to: Article }[] = [];
  for (const article of left) {
    const last = groups[groups.length - 1];
    if (last !== undefined && article.ordinal === last.to.ordinal + 1) last.to = article;
    else groups.push({ from: article, to: article });
  }
  if (groups.length === 0) return undefined;
  return groups
    .slice(0, maxGroups)
    .map((g) => (g.from.number === g.to.number ? g.from.number : `${g.from.number}-${g.to.number}`))
    .join(", ");
};

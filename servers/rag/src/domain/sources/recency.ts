/**
 * A mild preference for recent documents, applied after the reranker: each result's place is read as a score
 * from 1 (first) down to 0 (last), and a document dated by its kind's recency field gets up to RECENCY_WEIGHT
 * more, halving every RECENCY_HALF_LIFE_DAYS of age. A clearly better passage keeps its place over a newer
 * one; near-ties go to the newer. A result with no date gets nothing. Pure.
 */

export const RECENCY_WEIGHT = 0.15;
export const RECENCY_HALF_LIFE_DAYS = 365;

const DAY_MS = 86_400_000;

/** 1 for a date today or later, halving with each half-life of age; 0 for none or an unreadable one. */
export const recencyOf = (date: string | undefined, now: Date): number => {
  if (date === undefined) return 0;
  const at = Date.parse(date.length === 10 ? `${date}T00:00:00Z` : date);
  if (Number.isNaN(at)) return 0;
  const age = Math.max(0, (now.getTime() - at) / DAY_MS);
  return 0.5 ** (age / RECENCY_HALF_LIFE_DAYS);
};

/** The results in their new order, each with the recency that moved it; a stable sort, so equals keep their order. */
export const preferRecent = <T>(ordered: readonly T[], dateOf: (item: T) => string | undefined, now: Date): readonly { readonly item: T; readonly recency: number }[] => {
  const n = ordered.length;
  return ordered
    .map((item, i) => {
      const recency = recencyOf(dateOf(item), now);
      return { item, recency, score: (n <= 1 ? 1 : 1 - i / (n - 1)) + RECENCY_WEIGHT * recency, i };
    })
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(({ item, recency }) => ({ item, recency }));
};

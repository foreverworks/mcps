/** The leading items whose text fits a byte budget; the first is always kept, so a page is never empty. */
export const withinBudget = <T>(items: readonly T[], bytesOf: (item: T) => number, budget: number): readonly T[] => {
  let used = 0;
  const kept: T[] = [];
  for (const item of items) {
    if (kept.length > 0 && used >= budget) break;
    kept.push(item);
    used += bytesOf(item);
  }
  return kept;
};

/**
 * Names as people type them. Bucharest's stops are written both with
 * diacritics ("Piața Unirii") and without ("Piata Unirii"), sometimes with
 * the cedilla letters (ş, ţ) instead of comma below; a search must find all
 * of them from any of them. Pure.
 */

/** Lower case, no diacritics, punctuation as spaces, single spaces: "Piața Unirii 1 (M1/3)" is "piata unirii 1 m1 3". */
export const normalised = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Romanian's correct letters: comma below, not cedilla. */
export const displayName = (name: string): string =>
  name.replace(/ş/g, "ș").replace(/Ş/g, "Ș").replace(/ţ/g, "ț").replace(/Ţ/g, "Ț").replace(/\s+/g, " ").trim();

/** Edit distance, stopping early once it passes `limit`. */
export const editDistance = (a: string, b: string, limit: number): number => {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length] ?? limit + 1;
};

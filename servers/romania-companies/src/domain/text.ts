/**
 * Romanian text as people type it and as the registers write it: with or
 * without diacritics, with the comma-below letters (ș, ț) or the cedilla ones
 * (ş, ţ) the older files use, in any case. Pure.
 */

/** Lower case, no diacritics, single spaces: "Bucureşti  Sectorul 6" is "bucuresti sectorul 6". */
export const fold = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** The words of a text, folded: letters and digits only. */
export const wordsOf = (text: string): readonly string[] => fold(text).match(/[a-z0-9]+/g) ?? [];

/**
 * A full-text query that needs every word, the last one as a prefix ("dante
 * intern" finds DANTE INTERNATIONAL SA). Quoted, so no word is read as an
 * FTS5 operator. Undefined when the text has no word.
 */
export const ftsQuery = (text: string, maxWords = 8): string | undefined => {
  const words = wordsOf(text).slice(0, maxWords);
  if (words.length === 0) return undefined;
  return words.map((w, i) => (i === words.length - 1 ? `"${w}"*` : `"${w}"`)).join(" ");
};

/** dd/mm/yyyy, as ONRC writes dates, as YYYY-MM-DD; undefined for anything else. */
export const isoFromRomanian = (text: string): string | undefined => {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text.trim());
  return m === null ? undefined : `${m[3]}-${m[2]}-${m[1]}`;
};

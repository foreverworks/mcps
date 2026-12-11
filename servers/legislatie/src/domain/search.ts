import { fail, inputError } from "./errors.js";
import type { Article, LegalDocument } from "./types.js";

/** One article that matches, with a short excerpt around the first match. */
export type Hit = { readonly number: string; readonly label: string; readonly heading: string; readonly path: readonly string[]; readonly excerpt: string; readonly score: number };

/** Text folded for matching: lower case, diacritics removed (ş and ș, ţ and ț alike), whitespace collapsed. */
export const fold = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** The folded text and, for each of its characters, where it stands in the original: what an excerpt needs. */
const foldWithMap = (text: string): { readonly folded: string; readonly origins: readonly number[] } => {
  let folded = "";
  const origins: number[] = [];
  for (let index = 0; index < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(index) ?? 0);
    if (/\s/u.test(char)) {
      if (folded !== "" && !folded.endsWith(" ")) {
        folded += " ";
        origins.push(index);
      }
    } else {
      const plain = char.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
      folded += plain;
      for (let unit = 0; unit < plain.length; unit++) origins.push(index);
    }
    index += char.length;
  }
  return { folded, origins };
};

/** Marks at the edge of a word, which a query word does not carry: "impozit," is the word "impozit". */
const EDGE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

const wordsOf = (query: string): readonly string[] => {
  const words = [...new Set(fold(query).split(" ").map((word) => word.replace(EDGE, "")).filter((word) => word !== ""))];
  if (words.length === 0) fail(inputError("the query has no words to look for"));
  return words;
};

const HEADING_WEIGHT = 10;
const TEXT_WEIGHT = 4;
const REPEAT_WEIGHT = 0.5;
const REPEAT_CAP = 5;
const NOTE_WEIGHT = 1;
const PROXIMITY_WEIGHT = 12;

/** Positions (word numbers) of the folded words that contain `word`. */
const occurrences = (tokens: readonly string[], word: string): readonly number[] => {
  const found: number[] = [];
  tokens.forEach((token, position) => {
    if (token.includes(word)) found.push(position);
  });
  return found;
};

/** The fewest words between the first and last of the shortest run that holds every query word, minus the query's own: 0 when they sit side by side. */
const smallestGap = (places: readonly (readonly number[])[]): number | undefined => {
  if (places.some((list) => list.length === 0)) return undefined;
  const all = places.flatMap((list, word) => list.map((position) => ({ position, word }))).sort((a, b) => a.position - b.position);
  const counts = new Array<number>(places.length).fill(0);
  let covered = 0;
  let best = Infinity;
  let left = 0;
  for (let right = 0; right < all.length; right++) {
    const entering = all[right];
    if (entering === undefined) continue;
    if ((counts[entering.word] = (counts[entering.word] ?? 0) + 1) === 1) covered++;
    while (covered === places.length) {
      const leaving = all[left];
      const edge = all[right];
      if (leaving === undefined || edge === undefined) break;
      best = Math.min(best, edge.position - leaving.position);
      if ((counts[leaving.word] = (counts[leaving.word] ?? 0) - 1) === 0) covered--;
      left++;
    }
  }
  return best === Infinity ? undefined : Math.max(0, best - (places.length - 1));
};

type Scored = { readonly article: Article; readonly score: number };

const scoreArticle = (article: Article, words: readonly string[]): number | undefined => {
  const heading = fold(article.heading);
  const text = fold(article.text);
  let notes: string | undefined;
  const inNotes = (word: string): boolean => (notes ??= fold(article.notes.join(" "))).includes(word);
  let score = 0;
  for (const word of words) {
    const inHeading = heading.includes(word);
    const inText = text.includes(word);
    if (!inHeading && !inText && !inNotes(word)) return undefined;
    if (inHeading) score += HEADING_WEIGHT;
    if (inText) score += TEXT_WEIGHT + REPEAT_WEIGHT * Math.min(REPEAT_CAP, text.split(word).length - 1);
    else if (!inHeading) score += NOTE_WEIGHT;
  }
  if (words.length > 1) {
    const tokens = `${heading} ${text}`.split(" ");
    const gap = smallestGap(words.map((word) => occurrences(tokens, word)));
    if (gap !== undefined) score += PROXIMITY_WEIGHT / (1 + gap);
  }
  return Math.round(score * 1000) / 1000;
};

const EXCERPT_LENGTH = 300;
const LEAD = 100;
const WORD_REACH = 60;

const isSpace = (char: string | undefined): boolean => char === undefined || /\s/u.test(char);

/** About 300 characters of `source` around `at`, starting and ending between words, with an ellipsis where it was cut. */
const windowAround = (source: string, at: number): string => {
  let start = Math.max(0, at - LEAD);
  while (start > 0 && !isSpace(source[start - 1])) start--;
  let end = Math.min(source.length, start + EXCERPT_LENGTH);
  const limit = Math.min(source.length, end + WORD_REACH);
  while (end < limit && !isSpace(source[end])) end++;
  const body = source.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "… " : ""}${body}${end < source.length ? " …" : ""}`;
};

const firstMatch = (source: string, words: readonly string[]): number | undefined => {
  const { folded, origins } = foldWithMap(source);
  let at: number | undefined;
  for (const word of words) {
    const found = folded.indexOf(word);
    if (found >= 0 && (at === undefined || found < at)) at = found;
  }
  return at === undefined ? undefined : (origins[at] ?? 0);
};

/** The text around the first query word in the article's text, else in its notes; the start of the text when only the heading holds a word. */
const excerptOf = (article: Article, words: readonly string[]): string => {
  const inText = firstMatch(article.text, words);
  if (inText !== undefined) return windowAround(article.text, inText);
  const notes = article.notes.join("\n");
  const inNotes = firstMatch(notes, words);
  if (inNotes !== undefined) return windowAround(notes, inNotes);
  return windowAround(article.text === "" ? article.heading : article.text, 0);
};

/** The articles holding every word of the query (folded), best first, at most `limit`. */
export const searchDocument = (doc: LegalDocument, query: string, limit: number): readonly Hit[] => {
  const words = wordsOf(query);
  const scored = doc.articles.flatMap((article): Scored[] => {
    const score = scoreArticle(article, words);
    return score === undefined ? [] : [{ article, score }];
  });
  // Best score first; the document's own order breaks a tie (the sort is stable and the articles come in order).
  scored.sort((a, b) => b.score - a.score || a.article.ordinal - b.article.ordinal);
  return scored.slice(0, Math.max(0, limit)).map(({ article, score }) => ({
    number: article.number,
    label: article.label,
    heading: article.heading,
    path: article.path,
    excerpt: excerptOf(article, words),
    score,
  }));
};

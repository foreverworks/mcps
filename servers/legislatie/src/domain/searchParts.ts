import { fail, inputError } from "./errors.js";
import { fold } from "./search.js";
import type { LegalDocument } from "./types.js";

/**
 * Search over what is not an article: the points and passages of text (the Normele metodologice, a decision) and
 * the annexes. search_in_act searches articles (search.ts); this is the half it does not see, kept apart so that
 * either can change its scoring alone. An annex is searched a window of lines at a time, since one annex can be
 * 400,000 characters (the Codul de procedură fiscală's): a hit names the window's offset, which read_annex takes.
 */

/** Where a part is, as the readers take it. */
export type PartPlace =
  | { readonly kind: "point" | "text"; readonly position: number; readonly number: string; readonly label: string; readonly path: readonly string[] }
  | { readonly kind: "annex"; readonly annex: number; readonly offset: number; readonly label: string; readonly name: string; readonly path: readonly string[] };

/** A part as a search sees it: the text to match, and where it is. Scoring of any kind (word counts, BM25) works on these. */
export type SearchablePart = { readonly place: PartPlace; readonly heading: string; readonly text: string; readonly notes: string };

/** One part that holds every word of a query. */
export type PartHit = { readonly place: PartPlace; readonly excerpt: string; readonly score: number };

/** How many characters of an annex a window holds, at most; a window ends at a line. */
export const ANNEX_WINDOW = 3_000;

/** An annex's text as windows of whole lines, each with the offset it starts at. */
const windowsOf = (text: string): readonly { readonly offset: number; readonly text: string }[] => {
  const out: { offset: number; text: string }[] = [];
  let start = 0;
  let at = 0;
  while (at < text.length) {
    const lineEnd = text.indexOf("\n", at);
    const end = lineEnd < 0 ? text.length : lineEnd;
    if (end - start > ANNEX_WINDOW && at > start) {
      out.push({ offset: start, text: text.slice(start, at - 1) });
      start = at;
    }
    at = end + 1;
  }
  if (start < text.length) out.push({ offset: start, text: text.slice(start) });
  return out;
};

/** Every point, passage and annex window of the act, in document order: the documents a merged search ranks beside the articles. */
export const searchableParts = (doc: LegalDocument): readonly SearchablePart[] => [
  ...doc.points.map(
    (point): SearchablePart => ({
      place: { kind: point.kind, position: point.ordinal + 1, number: point.number, label: point.label, path: point.path },
      heading: "",
      text: point.text,
      notes: point.notes.join("\n"),
    }),
  ),
  ...doc.annexes.flatMap((annex, index) =>
    windowsOf(annex.text).map(
      (window, nth): SearchablePart => ({
        place: { kind: "annex", annex: index + 1, offset: window.offset, label: annex.label, name: annex.name, path: annex.path },
        // The annex's name counts as a heading in its first window only, so one annex does not fill the hits with every window.
        heading: nth === 0 ? annex.name : "",
        text: window.text,
        notes: nth === 0 ? annex.notes.join("\n") : "",
      }),
    ),
  ),
];

/** Marks at the edge of a word, which a query word does not carry. */
const EDGE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/** The query's words, folded as the text is. */
export const queryWords = (query: string): readonly string[] => {
  const words = [...new Set(fold(query).split(" ").map((word) => word.replace(EDGE, "")).filter((word) => word !== ""))];
  if (words.length === 0) fail(inputError("the query has no words to look for"));
  return words;
};

/** Text folded one character at a time (whitespace kept as single characters), with where each folded character came from. */
const foldMapped = (text: string): { readonly folded: string; readonly origins: readonly number[] } => {
  let folded = "";
  const origins: number[] = [];
  for (let index = 0; index < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(index) ?? 0);
    const plain = /\s/u.test(char) ? " " : char.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
    folded += plain;
    for (let unit = 0; unit < plain.length; unit++) origins.push(index);
    index += char.length;
  }
  return { folded, origins };
};

export type Fields = { readonly heading: string; readonly text: string; readonly notes: string };

/** A part's score for the query's words, undefined when one word is in none of its fields. */
export type Scorer = (fields: Fields, words: readonly string[]) => number | undefined;

const HEADING_WEIGHT = 10;
const TEXT_WEIGHT = 4;
const REPEAT_WEIGHT = 0.5;
const REPEAT_CAP = 5;
const NOTE_WEIGHT = 1;

/** Each word scores where it is found (a heading most, the text, else only the notes), and a little more for each repeat in the text. */
export const countScorer: Scorer = (fields, words) => {
  const heading = fold(fields.heading);
  // Folded without collapsing whitespace or mapping positions: a query word holds no space. Measured on 2026-12-11 on
  // the whole Normele metodologice page (671 points, 62 annexes), this took a query from about 470 ms to about 45 ms.
  const text = fields.text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
  let notes: string | undefined;
  let score = 0;
  for (const word of words) {
    const inHeading = heading.includes(word);
    const inText = text.includes(word);
    if (!inHeading && !inText && !(notes ??= fold(fields.notes)).includes(word)) return undefined;
    if (inHeading) score += HEADING_WEIGHT;
    if (inText) score += TEXT_WEIGHT + REPEAT_WEIGHT * Math.min(REPEAT_CAP, text.split(word).length - 1);
    else if (!inHeading) score += NOTE_WEIGHT;
  }
  return Math.round(score * 1000) / 1000;
};

const EXCERPT_LENGTH = 300;
const LEAD = 100;

/** About 300 characters around the first query word in the text, else in the notes; the start of the text when only the heading holds one. */
const excerptOf = (fields: Fields, words: readonly string[]): string => {
  for (const source of [fields.text, fields.notes]) {
    const { folded, origins } = foldMapped(source);
    const found = words.map((word) => folded.indexOf(word)).filter((at) => at >= 0);
    if (found.length === 0) continue;
    const at = origins[Math.min(...found)] ?? 0;
    let start = Math.max(0, at - LEAD);
    while (start > 0 && !/\s/u.test(source[start - 1] ?? " ")) start--;
    const end = Math.min(source.length, start + EXCERPT_LENGTH);
    return `${start > 0 ? "… " : ""}${source.slice(start, end).replace(/\s+/g, " ").trim()}${end < source.length ? " …" : ""}`;
  }
  const lead = fields.text === "" ? fields.heading : fields.text;
  return `${lead.slice(0, EXCERPT_LENGTH).replace(/\s+/g, " ").trim()}${lead.length > EXCERPT_LENGTH ? " …" : ""}`;
};

/**
 * The points, passages and annex windows that hold every word of the query (folded: case and diacritics ignored),
 * best first, at most `limit`, one window per annex. `scorer` is the ranking: pass the articles' own to rank both
 * halves alike.
 */
export const searchParts = (doc: LegalDocument, query: string, limit: number, scorer: Scorer = countScorer): readonly PartHit[] => {
  const words = queryWords(query);
  const scored = searchableParts(doc).flatMap((part, order) => {
    const score = scorer(part, words);
    return score === undefined ? [] : [{ part, score, order }];
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  const annexesSeen = new Set<number>();
  const hits: PartHit[] = [];
  for (const { part, score } of scored) {
    if (hits.length >= Math.max(0, limit)) break;
    if (part.place.kind === "annex") {
      if (annexesSeen.has(part.place.annex)) continue;
      annexesSeen.add(part.place.annex);
    }
    hits.push({ place: part.place, excerpt: excerptOf(part, words), score });
  }
  return hits;
};

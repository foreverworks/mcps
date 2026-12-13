import { fail, inputError } from "./errors.js";
import type { Article, LegalDocument } from "./types.js";

/** One request item: one article, or a range taken by position ("38-39"). */
export type ArticleWanted = { readonly kind: "one"; readonly number: string } | { readonly kind: "range"; readonly from: string; readonly to: string };
export type ArticleSpec = readonly ArticleWanted[];

/**
 * One article answered, and whether it was asked for (false: a neighbour). `cut` is true when the article alone
 * (its text, and its notes when they are counted) is longer than the character limit: its text then ends at a line
 * boundary, its notes keep what room is left, and the selection is truncated.
 */
export type Picked = { readonly article: Article; readonly requested: boolean; readonly cut: boolean };

export type Selection = {
  readonly picked: readonly Picked[];
  /** Requested numbers the act does not have, canonical. */
  readonly missing: readonly string[];
  /** True when a limit stopped the selection before every requested article. */
  readonly truncated: boolean;
};

export type SelectionLimits = {
  readonly neighbours: boolean;
  readonly maxArticles: number;
  /** The most characters of text, and of notes when `notes` is set, one selection carries. */
  readonly maxChars: number;
  /** Whether the answer carries the notes: they then count against `maxChars`. */
  readonly notes: boolean;
};

/** The most items one spec may hold. */
export const MAX_SPEC_ITEMS = 50;

const SUPERSCRIPTS: Readonly<Record<string, string>> = { "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9" };

/** "art.", "Art", "Articolul", "articol", with the space and dot after it. */
const PREFIX = /^art(?:icolul|icol)?\.?\s*/i;
/** Digits, or digits grouped by dots as the Civil Code writes them ("1.385"). */
const DIGITS = "(\\d{1,3}(?:\\.\\d{3})+|\\d+)";
/** An inserted article's index ("^2" or "²"), and the letter of one inserted after it ("270^2 a)"). */
const INSERTED = "(?:\\s*\\^\\s*(\\d+)|([⁰¹²³⁴⁵⁶⁷⁸⁹]+))(?:\\s*([a-z])\\)?)?";
const ARABIC = new RegExp(`^${DIGITS}\\.?(?:${INSERTED})?\\.?$`);
const ROMAN = /^([IVXLCDM]+)(?:\s*\^\s*(\d+))?$/;
const UNIC = /^unic$/i;
const FOOTNOTE = /\s*\*+\)?$/;

const plainDigits = (digits: string): string => digits.replace(/\./g, "").replace(/^0+(?=\d)/, "");

/**
 * The canonical number in any way people write one ("6^1", "6¹", "art. 6 ^ 1", "Articolul 6^1"); undefined when it is not one.
 * An inserted article can carry a letter ("Articolul 270^2 a)" is "270^2a"). A letter on a plain number ("17 a)") is not read: it cites a letter of the article.
 * Besides digits: the roman numerals amending acts number their articles with ("I", "IV^1", capitals only) and the single article of a short act, "UNIC".
 */
export const articleNumber = (raw: string): string | undefined => {
  const text = raw.replace(/\s+/g, " ").trim();
  if (text === "" || text.length > 40) return undefined;
  // Older consolidations mark some articles with a footnote call after the number: "Articolul 211*)".
  const rest = text.replace(PREFIX, "").replace(FOOTNOTE, "").trim();
  if (UNIC.test(rest)) return "UNIC";
  const arabic = ARABIC.exec(rest);
  if (arabic !== null) {
    const base = plainDigits(arabic[1] ?? "");
    const inserted = arabic[2] ?? (arabic[3] === undefined ? undefined : [...arabic[3]].map((char) => SUPERSCRIPTS[char] ?? "").join(""));
    return inserted === undefined ? base : `${base}^${plainDigits(inserted)}${arabic[4] ?? ""}`;
  }
  const roman = ROMAN.exec(rest);
  if (roman !== null) return roman[2] === undefined ? (roman[1] ?? "") : `${roman[1]}^${plainDigits(roman[2])}`;
  return undefined;
};

const wantedNumber = (part: string, item: string): string => {
  const number = articleNumber(part);
  if (number === undefined) return fail(inputError(`"${part.trim()}" in "${item.trim()}" is not an article number (write 12, 6^1 or 6¹, a range as 38-39)`));
  return number;
};

/** "38-39, 582, 6^1" as a spec; fails with an input error on anything else. */
export const parseArticleSpec = (spec: string): ArticleSpec => {
  if (spec.trim() === "") fail(inputError("name at least one article (for example 12, or 38-39, 582, 6^1)"));
  const items = spec.split(/[,;]/);
  if (items.length > MAX_SPEC_ITEMS) fail(inputError(`at most ${MAX_SPEC_ITEMS} articles or ranges in one request, not ${items.length}`));
  return items.map((item): ArticleWanted => {
    if (item.trim() === "") fail(inputError(`"${spec.trim()}" has an empty item (a stray comma)`));
    const parts = item.split(/[-–]/);
    if (parts.length === 1) return { kind: "one", number: wantedNumber(item, item) };
    if (parts.length === 2) return { kind: "range", from: wantedNumber(parts[0] ?? "", item), to: wantedNumber(parts[1] ?? "", item) };
    return fail(inputError(`"${item.trim()}" is not an article or a range of two (38-39)`));
  });
};

/** The notes of an article, in order, each once: an amendment an article repeats under several of its parts is told once. */
const distinctNotes = (notes: readonly string[]): readonly string[] => [...new Set(notes)];

/** The size an article counts for against the character limit: its text, and its notes when they are sent. */
const sizeOf = (article: Article, withNotes: boolean): number => article.text.length + (withNotes ? distinctNotes(article.notes).reduce((sum, note) => sum + note.length, 0) : 0);

/** The text cut after the last whole line that fits, keeping at least the first line. */
const cutText = (text: string, maxChars: number): string => {
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const next = used + line.length + (kept.length === 0 ? 0 : 1);
    if (kept.length > 0 && next > maxChars) break;
    kept.push(line);
    used = next;
  }
  return kept.join("\n");
};

/** The article cut to `maxChars`: its text at a line, then as many whole notes, in order, as the room left holds. */
const cutArticle = (article: Article, maxChars: number, withNotes: boolean): Article => {
  const text = cutText(article.text, maxChars);
  if (!withNotes) return { ...article, text };
  const notes: string[] = [];
  let used = text.length;
  for (const note of distinctNotes(article.notes)) {
    if (used + note.length > maxChars) break;
    notes.push(note);
    used += note.length;
  }
  return { ...article, text, notes };
};

type Positions = { readonly first: ReadonlyMap<string, number>; readonly last: ReadonlyMap<string, number> };

const positionsOf = (articles: readonly Article[]): Positions => {
  const first = new Map<string, number>();
  const last = new Map<string, number>();
  articles.forEach((article, index) => {
    if (!first.has(article.number)) first.set(article.number, index);
    last.set(article.number, index);
  });
  return { first, last };
};

/** The article with its repeated notes told once; the article itself when it has none. */
const once = (article: Article): Article => {
  const notes = distinctNotes(article.notes);
  return notes.length === article.notes.length ? article : { ...article, notes };
};

/** The articles a spec asks for, in document order, within the limits. */
export const selectArticles = (doc: LegalDocument, spec: ArticleSpec, limits: SelectionLimits): Selection => {
  const { first, last } = positionsOf(doc.articles);
  const requested = new Set<number>();
  const missing: string[] = [];
  const miss = (number: string): void => {
    if (!missing.includes(number)) missing.push(number);
  };
  for (const wanted of spec) {
    if (wanted.kind === "one") {
      const from = first.get(wanted.number);
      if (from === undefined) {
        miss(wanted.number);
        continue;
      }
      for (let index = from; index <= (last.get(wanted.number) ?? from); index++) if (doc.articles[index]?.number === wanted.number) requested.add(index);
      continue;
    }
    const from = first.get(wanted.from);
    const to = last.get(wanted.to);
    if (from === undefined) miss(wanted.from);
    if (to === undefined) miss(wanted.to);
    if (from === undefined || to === undefined) continue;
    if (from > to) fail(inputError(`${wanted.from}-${wanted.to} runs backwards: article ${wanted.to} comes before article ${wanted.from} in this act`));
    for (let index = from; index <= to; index++) requested.add(index);
  }

  const inOrder = [...requested].sort((a, b) => a - b);
  const chosen = new Map<number, boolean>();
  let used = 0;
  let truncated = false;
  for (const index of inOrder) {
    const article = doc.articles[index];
    if (article === undefined) continue;
    if (chosen.size >= limits.maxArticles) {
      truncated = true;
      break;
    }
    const size = sizeOf(article, limits.notes);
    if (used + size <= limits.maxChars) {
      chosen.set(index, false);
      used += size;
      continue;
    }
    // An article that alone is longer than the limit is still answered, cut at a line; one that merely does not fit after others waits for another request.
    if (chosen.size === 0) chosen.set(index, true);
    truncated = true;
    break;
  }

  if (limits.neighbours && !truncated) {
    const neighbours = new Set<number>();
    for (const index of inOrder) for (const near of [index - 1, index + 1]) if (near >= 0 && near < doc.articles.length && !requested.has(near)) neighbours.add(near);
    for (const index of [...neighbours].sort((a, b) => a - b)) {
      const article = doc.articles[index];
      if (article === undefined || chosen.size >= limits.maxArticles || used + sizeOf(article, limits.notes) > limits.maxChars) continue;
      chosen.set(index, false);
      used += sizeOf(article, limits.notes);
    }
  }

  const picked = [...chosen.entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([index, cut]): Picked[] => {
      const article = doc.articles[index];
      if (article === undefined) return [];
      return [{ article: cut ? cutArticle(article, limits.maxChars, limits.notes) : once(article), requested: requested.has(index), cut }];
    });
  return { picked, missing, truncated };
};

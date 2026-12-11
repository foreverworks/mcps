import { fail, inputError } from "./errors.js";
import { type PartPlace, searchableParts } from "./searchParts.js";
import type { LegalDocument } from "./types.js";

/** Where a hit is, as the readers take it: an article by number, a point or passage by position, an annex window by offset. */
export type Place =
  | { readonly kind: "article"; readonly number: string; readonly label: string; readonly heading: string; readonly path: readonly string[] }
  | PartPlace;

/** One part of the act that matches, with a short excerpt around the best match. */
export type Hit = { readonly place: Place; readonly excerpt: string; readonly score: number };

/** What a search finds. `partial` is true when no part holds every word of the query and the hits are the ones that hold most of them. */
export type SearchResult = { readonly hits: readonly Hit[]; readonly partial: boolean };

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

/*
 * How a part is scored
 * --------------------
 * The act is searched as one collection of parts: every article, every point and passage of text outside the
 * articles (the Normele metodologice), and every annex a window of about 3,000 characters at a time
 * (searchParts.ts). They share one index, so a point and an article are ranked alike. Below, "article" means any
 * of these parts.
 *
 * A query is folded and split into words; words that carry no meaning of their own ("de", "pentru") are dropped
 * unless nothing else is left. Each word is looked for in three ways, strongest first: the same word, a word with
 * the same Romanian stem ("cota", "cotele", "cotei"), a longer word that starts with it ("impozitare" for
 * "impozit"). A match counts 1, 0.6 or 0.4 of an occurrence.
 *
 * The score of an article is the sum, over the query words it holds, of
 *   - a BM25 term score over its text (and, at 0.3, its amendment notes): the inverse document frequency of the
 *     word over the act's articles, so "standard" weighs more than "TVA" inside the VAT title, times a saturating
 *     function of how often it occurs, divided by the article's length against the average, so a huge definitions
 *     article does not win by volume;
 *   - a heading bonus of 0.8 of the word's idf, once: it cannot beat a strong body match (a body term reaches up to
 *     2.2 idf at saturation, plus the proximity bonus), it lifts an article whose heading names the subject;
 * plus a proximity bonus: the words found together in the smallest window of the text (a paragraph break counts as
 * a stretch of words) earn up to 0.6 of their idf, falling off with every word between them.
 *
 * The default is AND: only articles that hold every word. When none does, and the query has at least three words,
 * the articles that hold at least 60% of them (and two) are returned, scored the same way, with `partial: true`.
 *
 * Everything a query needs, folded words, positions, stems and counts, is built once per parsed document
 * (a WeakMap keyed by the LegalDocument). Measured 2026-12-11 on the live Codul civil (2,674 articles, 6.3 MB page),
 * five runs on a development machine under tsx: the first query, which builds the index, takes 310 to 540 ms; after it a
 * query takes a median of 7 to 14 ms, 14 to 67 ms at the 95th percentile and 14 to 105 ms at worst (a word that
 * holds most of the code, with the box busy), over ten queries of one to four words.
 */

const WORD = /[\p{L}\p{N}]+/gu;
const tokensOf = (text: string): string[] => fold(text).match(WORD) ?? [];

/** Words that carry no meaning of their own; a query made of nothing else keeps them. */
const STOP_WORDS: ReadonlySet<string> = new Set(
  "a al ale ai ca care ce cu da de din e fi in la le lui mai nu o pe pentru prin sa se si sau sunt un una unei unui va".split(" "),
);

/** Extra word positions for each paragraph break, so words in different paragraphs stand farther apart. */
const PARAGRAPH_GAP = 8;

/** The folded words of a text and where each stands: its index, plus a stretch for every paragraph (line) before it. */
const positioned = (text: string): { readonly tokens: readonly string[]; readonly positions: readonly number[] } => {
  const tokens: string[] = [];
  const positions: number[] = [];
  text.split("\n").forEach((line, paragraph) => {
    for (const token of tokensOf(line)) {
      positions.push(tokens.length + paragraph * PARAGRAPH_GAP);
      tokens.push(token);
    }
  });
  return { tokens, positions };
};

const isNumber = (word: string): boolean => /^\p{N}/u.test(word);

/** Endings of Romanian nouns and adjectives (folded): plural, definite article, genitive. Longest first. */
const ENDINGS: readonly string[] = [
  "urilor", "iilor", "atilor", "ilor", "elor", "ului", "iile", "urile", "iei", "ile", "ele", "uri", "ul", "lor", "ei", "ii", "ie", "ea", "ia", "le", "a", "e", "i", "u",
].sort((a, b) => b.length - a.length);

const MIN_STEM = 3;
const MIN_STEMMED_WORD = 4;

/** A light stem: the word without one common ending, so "cota", "cotele", "cotei" and "cotelor" are all "cot". Numbers and short words stay. */
export const stem = (word: string): string => {
  if (word.length < MIN_STEMMED_WORD || isNumber(word)) return word;
  for (const ending of ENDINGS) if (word.endsWith(ending) && word.length - ending.length >= MIN_STEM) return word.slice(0, -ending.length);
  return word;
};

/** A part as the index sees it: its place, and the fields that are matched. */
type Unit = { readonly place: Place; readonly heading: string; readonly text: string; readonly notes: string };

const unitsOf = (doc: LegalDocument): readonly Unit[] => [
  ...doc.articles.map(
    (article): Unit => ({
      place: { kind: "article", number: article.number, label: article.label, heading: article.heading, path: article.path },
      heading: article.heading,
      text: article.text,
      notes: article.notes.join("\n"),
    }),
  ),
  ...searchableParts(doc),
];

/** Where a word stands in the articles: for each article that holds it, in article order, its text positions and how often the heading and the notes hold it. */
type Postings = { readonly articles: number[]; readonly positions: number[][]; readonly heading: number[]; readonly notes: number[] };

type Index = {
  readonly units: readonly Unit[];
  readonly count: number;
  /** Words of each article's text. */
  readonly lengths: readonly number[];
  readonly average: number;
  readonly vocabulary: ReadonlyMap<string, Postings>;
  readonly byStem: ReadonlyMap<string, readonly string[]>;
};

const indexes = new WeakMap<LegalDocument, Index>();

const buildIndex = (doc: LegalDocument): Index => {
  const vocabulary = new Map<string, Postings>();
  const lengths: number[] = [];
  const postingsOf = (token: string, article: number): { postings: Postings; at: number } => {
    let postings = vocabulary.get(token);
    if (postings === undefined) vocabulary.set(token, (postings = { articles: [], positions: [], heading: [], notes: [] }));
    if (postings.articles[postings.articles.length - 1] !== article) {
      postings.articles.push(article);
      postings.positions.push([]);
      postings.heading.push(0);
      postings.notes.push(0);
    }
    return { postings, at: postings.articles.length - 1 };
  };
  const units = unitsOf(doc);
  units.forEach((article, number) => {
    const text = positioned(article.text);
    lengths.push(text.tokens.length);
    text.tokens.forEach((token, i) => {
      const { postings, at } = postingsOf(token, number);
      postings.positions[at]?.push(text.positions[i] ?? 0);
    });
    for (const token of tokensOf(article.heading)) {
      const { postings, at } = postingsOf(token, number);
      postings.heading[at] = (postings.heading[at] ?? 0) + 1;
    }
    for (const token of tokensOf(article.notes)) {
      const { postings, at } = postingsOf(token, number);
      postings.notes[at] = (postings.notes[at] ?? 0) + 1;
    }
  });
  const byStem = new Map<string, string[]>();
  for (const token of vocabulary.keys()) {
    const key = stem(token);
    const group = byStem.get(key);
    if (group === undefined) byStem.set(key, [token]);
    else group.push(token);
  }
  const total = lengths.reduce((sum, length) => sum + length, 0);
  return { units, count: units.length, lengths, average: lengths.length === 0 ? 1 : Math.max(1, total / lengths.length), vocabulary, byStem };
};

const indexOf = (doc: LegalDocument): Index => {
  let index = indexes.get(doc);
  if (index === undefined) indexes.set(doc, (index = buildIndex(doc)));
  return index;
};

const wordsOf = (query: string): readonly string[] => {
  const words = [...new Set(tokensOf(query))];
  if (words.length === 0) fail(inputError("the query has no words to look for"));
  const meaningful = words.filter((word) => !STOP_WORDS.has(word) && word.length > 1);
  return meaningful.length > 0 ? meaningful : words;
};

const EXACT_WEIGHT = 1;
const STEM_WEIGHT = 0.6;
const PREFIX_WEIGHT = 0.4;
const PREFIX_MIN = 4;

const K1 = 1.2;
const B = 0.4;
const NOTE_WEIGHT = 0.3;
const HEADING_WEIGHT = 0.8;
const PROXIMITY_WEIGHT = 0.6;
const PROXIMITY_SCALE = 6;
/** In a partial answer an article holds at least this share of the words (and at least two). */
const PARTIAL_SHARE = 0.6;

/** What one query word finds in one article. */
type Found = { text: number; heading: number; notes: number; positions: number[] };

type Term = {
  readonly word: string;
  readonly idf: number;
  readonly found: ReadonlyMap<number, Found>;
  /** The words of the act that count as this one. */
  readonly tokens: ReadonlySet<string>;
};

const termOf = (index: Index, word: string): Term => {
  const tokens = new Map<string, number>();
  if (index.vocabulary.has(word)) tokens.set(word, EXACT_WEIGHT);
  if (!isNumber(word)) {
    for (const token of index.byStem.get(stem(word)) ?? []) if (!tokens.has(token)) tokens.set(token, STEM_WEIGHT);
    if (word.length >= PREFIX_MIN) for (const token of index.vocabulary.keys()) if (token.startsWith(word) && !tokens.has(token)) tokens.set(token, PREFIX_WEIGHT);
  }
  const found = new Map<number, Found>();
  for (const [token, weight] of tokens) {
    const postings = index.vocabulary.get(token);
    if (postings === undefined) continue;
    postings.articles.forEach((article, at) => {
      let entry = found.get(article);
      if (entry === undefined) found.set(article, (entry = { text: 0, heading: 0, notes: 0, positions: [] }));
      const positions = postings.positions[at] ?? [];
      entry.text += weight * positions.length;
      entry.heading = Math.max(entry.heading, (postings.heading[at] ?? 0) > 0 ? weight : 0);
      entry.notes += weight * (postings.notes[at] ?? 0);
      for (const position of positions) entry.positions.push(position);
    });
  }
  for (const entry of found.values()) if (entry.positions.length > 1) entry.positions.sort((a, b) => a - b);
  const df = found.size;
  return { word, idf: Math.log(1 + (index.count - df + 0.5) / (df + 0.5)), found, tokens: new Set(tokens.keys()) };
};

/** The smallest run of positions that holds every list, as its first and last position; undefined when a list is empty. */
const smallestWindow = (places: readonly (readonly number[])[]): { readonly start: number; readonly end: number } | undefined => {
  if (places.length === 0 || places.some((list) => list.length === 0)) return undefined;
  const all = places.flatMap((list, word) => list.map((position) => ({ position, word }))).sort((a, b) => a.position - b.position);
  const counts = new Array<number>(places.length).fill(0);
  let covered = 0;
  let best: { start: number; end: number } | undefined;
  let left = 0;
  for (let right = 0; right < all.length; right++) {
    const entering = all[right];
    if (entering === undefined) continue;
    if ((counts[entering.word] = (counts[entering.word] ?? 0) + 1) === 1) covered++;
    while (covered === places.length) {
      const leaving = all[left];
      if (leaving === undefined) break;
      if (best === undefined || entering.position - leaving.position < best.end - best.start) best = { start: leaving.position, end: entering.position };
      if ((counts[leaving.word] = (counts[leaving.word] ?? 0) - 1) === 0) covered--;
      left++;
    }
  }
  return best;
};

type Scored = { readonly article: Unit; readonly score: number; readonly window: { readonly start: number; readonly end: number } | undefined };

const scoreArticle = (index: Index, article: Unit, at: number, terms: readonly Term[]): Scored => {
  const length = index.lengths[at] ?? 0;
  const norm = 1 - B + (B * length) / index.average;
  let score = 0;
  const lists: (readonly number[])[] = [];
  let listed = 0;
  for (const term of terms) {
    const found = term.found.get(at);
    if (found === undefined) continue;
    const tf = found.text + NOTE_WEIGHT * found.notes;
    if (tf > 0) score += (term.idf * tf * (K1 + 1)) / (tf + K1 * norm);
    score += HEADING_WEIGHT * term.idf * Math.min(1, found.heading);
    if (found.positions.length > 0) {
      lists.push(found.positions);
      listed += term.idf;
    }
  }
  const window = lists.length > 1 ? smallestWindow(lists) : undefined;
  if (window !== undefined) {
    const excess = Math.max(0, window.end - window.start - (lists.length - 1));
    score += (PROXIMITY_WEIGHT * listed) / (1 + excess / PROXIMITY_SCALE);
  }
  return { article, score: Math.round(score * 1000) / 1000, window };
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

/** Where in `source` (a character of the original) the first word that `wanted` accepts begins, given its position as the index counts it. */
const locate = (source: string, wanted: (token: string, position: number) => boolean): number | undefined => {
  let words = 0;
  let offset = 0;
  const lines = source.split("\n");
  for (const [paragraph, line] of lines.entries()) {
    const { folded, origins } = foldWithMap(line);
    for (const match of folded.matchAll(WORD)) {
      if (wanted(match[0], words + paragraph * PARAGRAPH_GAP)) return offset + (origins[match.index] ?? 0);
      words++;
    }
    offset += line.length + 1;
  }
  return undefined;
};

/** The text around the best match in the article's text: where the words stand together, else the rarest word; else the first match in its notes; the start of the text when only the heading holds a word. */
const excerptOf = (article: Unit, terms: readonly Term[], at: number, window: Scored["window"]): string => {
  const present = terms.filter((term) => term.found.has(at));
  const rarest = [...present].sort((a, b) => b.idf - a.idf)[0];
  const inText =
    window !== undefined
      ? locate(article.text, (_, position) => position === window.start)
      : rarest === undefined
        ? undefined
        : locate(article.text, (token) => rarest.tokens.has(token));
  const anyText = inText ?? locate(article.text, (token) => present.some((term) => term.tokens.has(token)));
  if (anyText !== undefined) return windowAround(article.text, anyText);
  const notes = article.notes;
  const inNotes = locate(notes, (token) => present.some((term) => term.tokens.has(token)));
  if (inNotes !== undefined) return windowAround(notes, inNotes);
  return windowAround(article.text === "" ? article.heading : article.text, 0);
};

/**
 * The parts holding every word of the query (folded, with the endings of Romanian forgiven), best first, at most
 * `limit`, one window per annex; when none does and the query has three words or more, the ones holding most of
 * them, with `partial`.
 */
export const searchDocument = (doc: LegalDocument, query: string, limit: number): SearchResult => {
  const words = wordsOf(query);
  const index = indexOf(doc);
  const terms = words.map((word) => termOf(index, word));
  const smallest = terms.reduce((a, b) => (b.found.size < a.found.size ? b : a));
  let candidates = [...smallest.found.keys()].filter((at) => terms.every((term) => term.found.has(at)));
  let partial = false;
  if (candidates.length === 0 && terms.length >= 3) {
    const needed = Math.max(2, Math.ceil(PARTIAL_SHARE * terms.length));
    const counts = new Map<number, number>();
    for (const term of terms) for (const at of term.found.keys()) counts.set(at, (counts.get(at) ?? 0) + 1);
    candidates = [...counts].filter(([, count]) => count >= needed).map(([at]) => at);
    partial = candidates.length > 0;
  }
  const scored = candidates.flatMap((at): (Scored & { readonly at: number })[] => {
    const unit = index.units[at];
    return unit === undefined ? [] : [{ ...scoreArticle(index, unit, at, terms), at }];
  });
  // Best score first; the index's order (articles, then points, then annexes, each in document order) breaks a tie.
  scored.sort((a, b) => b.score - a.score || a.at - b.at);
  const annexesSeen = new Set<number>();
  const hits: Hit[] = [];
  for (const { article, score, window, at } of scored) {
    if (hits.length >= Math.max(0, limit)) break;
    const { place } = article;
    if (place.kind === "annex") {
      if (annexesSeen.has(place.annex)) continue;
      annexesSeen.add(place.annex);
    }
    hits.push({ place, excerpt: excerptOf(article, terms, at, window), score });
  }
  return { hits, partial };
};

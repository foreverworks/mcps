import { articleNumber } from "./articles.js";
import { fail, inputError, notFound } from "./errors.js";
import { appliesTo, articlesNamed, pointNumber } from "./points.js";
import { fold } from "./search.js";
import type { Annex, Division, LegalDocument, Point } from "./types.js";

/**
 * The parts of an act that are not articles, chosen the way people cite them: a point by its number inside the
 * division that numbers it ("pct. 13 din titlul II al Normelor"), a range of points, every point of a division, the
 * points that apply one article of the Code; an annex by its number or label, read a page at a time.
 */

/** One end of a request: a point's number ("13", "5^1", "1.1") or a position in the act ("#12", from 1, as answers show it). */
export type PointRef = { readonly kind: "number"; readonly number: string } | { readonly kind: "position"; readonly position: number };
export type PointWanted = { readonly kind: "one"; readonly ref: PointRef } | { readonly kind: "range"; readonly from: PointRef; readonly to: PointRef };

/** The most items one request may hold, as for articles. */
export const MAX_POINT_ITEMS = 50;

const refText = (ref: PointRef): string => (ref.kind === "number" ? ref.number : `#${ref.position}`);

const parseRef = (part: string, item: string): PointRef => {
  const text = part.trim();
  const position = /^#\s*(\d{1,6})$/.exec(text)?.[1];
  if (position !== undefined && Number(position) >= 1) return { kind: "position", position: Number(position) };
  const number = pointNumber(text);
  if (number === undefined) return fail(inputError(`"${text}" in "${item.trim()}" is not a point number (write 13, 5^1 or 1.1, a position as #12, a range as 13-18)`));
  return { kind: "number", number };
};

/** "13-18, 5^1, #40" as a request; fails with an input error on anything else. */
export const parsePointSpec = (spec: string): readonly PointWanted[] => {
  if (spec.trim() === "") fail(inputError("name at least one point (for example 13, or 13-18, 5^1, #40)"));
  const items = spec.split(/[,;]/);
  if (items.length > MAX_POINT_ITEMS) fail(inputError(`at most ${MAX_POINT_ITEMS} points or ranges in one request, not ${items.length}`));
  return items.map((item): PointWanted => {
    if (item.trim() === "") fail(inputError(`"${spec.trim()}" has an empty item (a stray comma)`));
    // A dash between two ends; the budget norms' "1.1" has none, "#12" neither.
    const parts = item.split(/\s*[-–]\s*/);
    if (parts.length === 1) return { kind: "one", ref: parseRef(item, item) };
    if (parts.length === 2) return { kind: "range", from: parseRef(parts[0] ?? "", item), to: parseRef(parts[1] ?? "", item) };
    return fail(inputError(`"${item.trim()}" is not a point or a range of two (13-18)`));
  });
};

const ROMAN_VALUES: Readonly<Record<string, number>> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };

const romanValue = (word: string): number | undefined => {
  if (!/^[ivxlcdm]+$/.test(word)) return undefined;
  let total = 0;
  for (let index = 0; index < word.length; index++) {
    const value = ROMAN_VALUES[word[index] ?? ""] ?? 0;
    const next = ROMAN_VALUES[word[index + 1] ?? ""] ?? 0;
    total += value < next ? -value : value;
  }
  return total;
};

/**
 * A division's label as a key that matches however people write it: case, diacritics and punctuation ignored,
 * "nr." and the "a" of "a 5-a" dropped, roman numerals read as numbers. "Secţiunea a 5-a", "sectiunea 5" and
 * "SECȚIUNEA a 5-a" are one key, as are "Titlul II" and "titlul 2", "Anexa nr. 1" and "anexa 1".
 */
export const labelKey = (label: string): string =>
  fold(label)
    .replace(/(\d)\s*-\s*(?:a|lea)\b/g, "$1")
    .replace(/[^\p{L}\p{N}^]+/gu, " ")
    .split(" ")
    .filter((word) => word !== "" && word !== "a" && word !== "nr")
    .map((word) => word.replace(/^[ivxlcdm]+(?=\^|$)/, (roman) => String(romanValue(roman) ?? roman)))
    .join(" ");

/** "Titlul II > Capitolul II" (or "/" between them) as the keys of each label, outermost first. */
export const parseDivisionPath = (text: string): readonly string[] => {
  const keys = text
    .split(/[>/»]/)
    .map(labelKey)
    .filter((key) => key !== "");
  if (keys.length === 0) fail(inputError(`"${text}" names no division (write a label from act_outline: "Titlul II", or "Titlul II > Capitolul I")`));
  return keys;
};

/** True when the path holds every wanted label, in that order (not necessarily one after the other). */
const pathHolds = (path: readonly string[], wanted: readonly string[]): boolean => {
  let at = 0;
  for (const label of path) if (at < wanted.length && labelKey(label) === wanted[at]) at++;
  return at === wanted.length;
};

const pathText = (path: readonly string[]): string => (path.length === 0 ? "the act itself, outside any division" : path.join(" > "));

export type PointQuery = {
  /** Keys of the division's labels (parseDivisionPath); empty for the whole act. */
  readonly division: readonly string[];
  /** The points asked for; undefined for every point of the division. */
  readonly spec: readonly PointWanted[] | undefined;
  /** Keep only the points whose opening words apply this article (canonical number). */
  readonly article: string | undefined;
};

export type PickedPoint = { readonly point: Point; readonly appliesTo: string | undefined; readonly cut: boolean };

export type PointSelection = {
  readonly picked: readonly PickedPoint[];
  /** What was asked for and not found, as written in the request. */
  readonly missing: readonly string[];
  /** True when a limit stopped the answer before every point asked for. */
  readonly truncated: boolean;
  /** The request that reads what a limit held back: positions, "#41-#57, #60"; undefined when nothing was. */
  readonly next: string | undefined;
};

/** What one selection carries at most; the notes count against `maxChars` when they are sent (`notes`), as read_articles counts them. */
export type PointLimits = { readonly maxPoints: number; readonly maxChars: number; readonly notes: boolean };

/** The size a point counts for against the character limit: its text, and its notes when they are sent. */
const pointSize = (point: Point, withNotes: boolean): number => point.text.length + (withNotes ? point.notes.reduce((sum, note) => sum + note.length, 0) : 0);

/** A point too long for the limit: its text cut at a line, then as many whole notes, in order, as the room left holds. */
const cutPoint = (point: Point, maxChars: number, withNotes: boolean): Point => {
  const text = cutAtLine(point.text, maxChars);
  let used = text.length;
  const notes: string[] = [];
  if (withNotes) {
    for (const note of point.notes) {
      if (used + note.length > maxChars) break;
      notes.push(note);
      used += note.length;
    }
  }
  return { ...point, text, notes };
};

/** The article a request names, as a canonical number; fails with an input error on anything else. */
export const wantedArticle = (raw: string): string => articleNumber(raw) ?? fail(inputError(`"${raw.trim()}" is not an article number (write 25, or 6^1)`));

/** The text cut after the last whole line that fits, keeping at least the first line (cut inside it when it alone is longer). */
export const cutAtLine = (text: string, maxChars: number): string => {
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const next = used + line.length + (kept.length === 0 ? 0 : 1);
    if (kept.length > 0 && next > maxChars) break;
    kept.push(line);
    used = next;
  }
  const out = kept.join("\n");
  return out.length > maxChars ? out.slice(0, maxChars) : out;
};

/** Groups of consecutive positions in `order`, as "#a-#b" (from 1), at most `maxGroups` of them. */
const positionsSpec = (left: readonly Point[], order: ReadonlyMap<number, number>, maxGroups: number): string | undefined => {
  const groups: { from: Point; to: Point }[] = [];
  for (const point of left) {
    const last = groups[groups.length - 1];
    if (last !== undefined && order.get(point.ordinal) === (order.get(last.to.ordinal) ?? -2) + 1) last.to = point;
    else groups.push({ from: point, to: point });
  }
  if (groups.length === 0) return undefined;
  return groups
    .slice(0, maxGroups)
    .map((g) => (g.from === g.to ? `#${g.from.ordinal + 1}` : `#${g.from.ordinal + 1}-#${g.to.ordinal + 1}`))
    .join(", ");
};

/** The points a query asks for, in document order, within the limits. */
export const selectPoints = (doc: LegalDocument, query: PointQuery, limits: PointLimits): PointSelection => {
  const inDivision = query.division.length === 0 ? doc.points : doc.points.filter((point) => pathHolds(point.path, query.division));
  const scope = query.article === undefined ? inDivision : inDivision.filter((point) => articlesNamed(appliesTo(point) ?? "").includes(query.article ?? ""));
  const order = new Map(scope.map((point, index) => [point.ordinal, index]));
  const missing: string[] = [];
  const miss = (ref: PointRef): void => {
    if (!missing.includes(refText(ref))) missing.push(refText(ref));
  };

  /** The scope indexes a reference names: one point, or every point of that number when they share one division. */
  const resolve = (ref: PointRef): readonly number[] => {
    if (ref.kind === "position") {
      const index = order.get(ref.position - 1);
      return index === undefined ? [] : [index];
    }
    const found = scope.flatMap((point, index) => (point.kind === "point" && point.number === ref.number ? [index] : []));
    const paths = [...new Set(found.map((index) => pathText(scope[index]?.path ?? [])))];
    if (paths.length > 1) {
      const shown = paths.slice(0, 8).join("; ");
      return fail(
        inputError(
          `point ${ref.number} is in ${paths.length} divisions (${shown}${paths.length > 8 ? "; ..." : ""}): say which with division, e.g. "${scope[found[0] ?? 0]?.path[0] ?? ""}"`,
        ),
      );
    }
    return found;
  };

  let requested: number[];
  if (query.spec === undefined) {
    requested = scope.map((_, index) => index);
  } else {
    const chosen = new Set<number>();
    for (const wanted of query.spec) {
      if (wanted.kind === "one") {
        const found = resolve(wanted.ref);
        if (found.length === 0) miss(wanted.ref);
        for (const index of found) chosen.add(index);
        continue;
      }
      const from = resolve(wanted.from)[0];
      const to = resolve(wanted.to).at(-1);
      if (from === undefined) miss(wanted.from);
      if (to === undefined) miss(wanted.to);
      if (from === undefined || to === undefined) continue;
      if (from > to) fail(inputError(`${refText(wanted.from)}-${refText(wanted.to)} runs backwards: ${refText(wanted.to)} comes before ${refText(wanted.from)} in this act`));
      for (let index = from; index <= to; index++) chosen.add(index);
    }
    requested = [...chosen].sort((a, b) => a - b);
  }

  const picked: PickedPoint[] = [];
  let used = 0;
  let truncated = false;
  for (const index of requested) {
    const point = scope[index];
    if (point === undefined) continue;
    if (picked.length >= limits.maxPoints) {
      truncated = true;
      break;
    }
    const size = pointSize(point, limits.notes);
    if (used + size <= limits.maxChars) {
      picked.push({ point, appliesTo: appliesTo(point), cut: false });
      used += size;
      continue;
    }
    // A point that alone is longer than the limit is still answered, cut at a line; one that merely does not fit after others waits for another request.
    if (picked.length === 0) picked.push({ point: cutPoint(point, limits.maxChars, limits.notes), appliesTo: appliesTo(point), cut: true });
    truncated = true;
    break;
  }
  // A cut point counts as done: asking for it again would cut it at the same place. Its rest comes from export_act.
  const done = new Set(picked.map((p) => p.point.ordinal));
  const left = requested.flatMap((index) => {
    const point = scope[index];
    return point === undefined || done.has(point.ordinal) ? [] : [point];
  });
  return { picked, missing, truncated, next: truncated ? positionsSpec(left, order, 20) : undefined };
};

/** One annex found: its position among the act's annexes (from 1) and the annex; the preamble is position 0. */
export type FoundAnnex = { readonly index: number; readonly annex: Annex };

const PREAMBLE_WORDS = new Set(["preamble", "preambul", "preambulul"]);

/**
 * The annex a request names: its position from act_outline ("2"), its label ("Anexa nr. 1", inside `division` when
 * several share it), or "preamble". `preambleRecorded` false: the source did not record the preamble, so an empty one
 * says nothing of whether the act has one.
 */
export const findAnnex = (doc: LegalDocument, which: string, division: readonly string[], { preambleRecorded = true }: { readonly preambleRecorded?: boolean } = {}): FoundAnnex => {
  const text = which.trim();
  if (PREAMBLE_WORDS.has(fold(text))) {
    if (doc.preamble === "" && !preambleRecorded) return fail(notFound(`the text of "${doc.title}" before its first article or point (its preamble, if it has one) is not recorded in this copy`));
    if (doc.preamble === "") return fail(notFound(`"${doc.title}" has no text before its first article or point`));
    return { index: 0, annex: { label: "Preamble", name: "", text: doc.preamble, notes: [], path: [] } };
  }
  if (doc.annexes.length === 0) return fail(notFound(`"${doc.title}" has no annexes`));
  if (/^#?\d+$/.test(text)) {
    const index = Number(text.replace("#", ""));
    const annex = doc.annexes[index - 1];
    if (annex === undefined) return fail(notFound(`"${doc.title}" has ${doc.annexes.length} annexes: ask for 1 to ${doc.annexes.length}, as act_outline numbers them`));
    return { index, annex };
  }
  const key = labelKey(text);
  const found = doc.annexes.flatMap((annex, at) => (labelKey(annex.label) === key && pathHolds(annex.path, division) ? [{ index: at + 1, annex }] : []));
  const only = found[0];
  if (only === undefined) {
    const labels = doc.annexes.slice(0, 12).map((annex, at) => `${at + 1}: ${[...annex.path, annex.label].join(" > ")}`);
    return fail(notFound(`"${doc.title}" has no annex "${text}"${division.length > 0 ? " in that division" : ""}; its annexes are ${labels.join("; ")}${doc.annexes.length > 12 ? "; ..." : ""}`));
  }
  if (found.length > 1) {
    const shown = found.slice(0, 8).map((f) => `${f.index}: ${[...f.annex.path, f.annex.label].join(" > ")}`);
    return fail(inputError(`${found.length} annexes are labelled "${only.annex.label}" (${shown.join("; ")}): ask for one by its number, or say which with division`));
  }
  return only;
};

/**
 * A page of a long text: from `offset`, at most `maxChars`, ending at a line (inside one only when that line alone is
 * longer); `next` is where the following page starts. The offsets handed out start a line or continue a cut one.
 */
export type TextPage = { readonly text: string; readonly offset: number; readonly next: number | undefined };

export const pageOfText = (text: string, offset: number, maxChars: number): TextPage => {
  if (offset < 0 || (offset > 0 && offset >= text.length)) return fail(inputError(`offset ${offset} is past the end: the text has ${text.length} characters`));
  const start = offset;
  const page = cutAtLine(text.slice(start), maxChars);
  const end = start + page.length;
  // Skip the line break the page stopped at.
  const next = end >= text.length ? undefined : text[end] === "\n" ? end + 1 : end;
  return { text: page, offset: start, next };
};

/** For each division of the outline, the points it holds: how many, and the first and last numbers. */
export type DivisionPoints = { readonly count: number; readonly first: string | undefined; readonly last: string | undefined };

/**
 * The points each division holds, by the path of every point: a division is found by the labels of the divisions
 * around it, so the "Capitolul I" of Titlul I and the one of Titlul II are told apart.
 */
export const pointsByDivision = (outline: readonly Division[], points: readonly Point[]): readonly (DivisionPoints | undefined)[] => {
  const chainKey = (labels: readonly string[]): string => labels.join("\u0000");
  const indexOf = new Map<string, number>();
  const stack: string[] = [];
  outline.forEach((division, index) => {
    stack.length = division.depth;
    stack.push(division.label);
    const key = chainKey(stack);
    if (!indexOf.has(key)) indexOf.set(key, index);
  });
  const tallies = outline.map((): { count: number; first: string | undefined; last: string | undefined } => ({ count: 0, first: undefined, last: undefined }));
  for (const point of points) {
    for (let depth = 1; depth <= point.path.length; depth++) {
      const tally = tallies[indexOf.get(chainKey(point.path.slice(0, depth))) ?? -1];
      if (tally === undefined) continue;
      tally.count++;
      if (point.kind === "point") {
        tally.first ??= point.number;
        tally.last = point.number;
      }
    }
  }
  return tallies.map((tally) => (tally.count === 0 ? undefined : tally));
};

/** What an act is written in besides articles, and which tool reads it: one sentence, or "" for an act of articles alone. */
export const holdings = (doc: LegalDocument): string => {
  const numbered = doc.points.filter((point) => point.kind === "point");
  const texts = doc.points.length - numbered.length;
  const parts = [
    numbered.length > 0 ? `${numbered.length} numbered points (read_points reads them by division and number, act_outline lists each division's)` : undefined,
    texts > 0 ? `${texts} passages of text outside any point (read_points reads them by position)` : undefined,
    doc.annexes.length > 0 ? `${doc.annexes.length} annexes (read_annex)` : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? "" : `It is written in ${parts.join(", ")}.`;
};

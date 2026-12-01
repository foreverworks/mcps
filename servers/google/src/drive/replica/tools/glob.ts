/**
 * Globs over a path relative to a folder, without a dependency and without a regular expression, so no
 * pattern can make the server's main thread spin.
 *
 * - `*` is anything but a slash, `?` one character but a slash, `[abc]` / `[!abc]` / `[a-z]` one character
 *   of a set (`^` negates as well as `!`), `\` takes the next character literally.
 * - `{a,b}` is expanded first, nesting allowed, into at most 64 alternatives; a path matches when any
 *   alternative does. A brace or bracket with no closing one is an input error.
 * - A segment that is exactly `**` stands for folders: `**` followed by more segments matches no folder
 *   or any number of them, and a last `**` matches one or more segments (so `dir/**` is everything below
 *   `dir`, not `dir` itself). Anywhere else inside a segment `**` is just `*`.
 * - A pattern matches the whole path, so `*.md` is the .md files of the folder itself and `**` + `/*.md`
 *   the ones at any depth. Pattern and path are compared in NFC.
 *
 * Matching splits the path into segments and fills a table over (pattern segment, path segment), and one
 * segment is matched by the classic star-backtracking scan, so a match costs at most the product of the
 * pattern's and the path's lengths.
 */
import { fail, inputError } from "../../domain/errors.js";

const MAX_PATTERN = 500;
const MAX_ALTERNATIVES = 64;

type Item = { readonly kind: "char"; readonly c: number } | { readonly kind: "any" } | { readonly kind: "star" } | { readonly kind: "set"; readonly negated: boolean; readonly ranges: readonly (readonly [number, number])[] };
type Segment = { readonly globstar: true } | { readonly globstar: false; readonly items: readonly Item[] };

const bad = (pattern: string, what: string): never => fail(inputError(`the glob "${pattern.slice(0, 80)}" has ${what}`));

/** The index of the `]` closing the set that opens at `at`: the first character after the `[` and an optional `!` / `^` is part of the set even when it is `]`. */
const setEnd = (pattern: string, at: number): number => {
  let i = at + 1;
  if (pattern.charAt(i) === "!" || pattern.charAt(i) === "^") i += 1;
  const close = pattern.indexOf("]", i + 1);
  return close === -1 ? bad(pattern, "a [ with no closing ]") : close;
};

/** `{a,b}` taken out, nested braces included: the pattern once per alternative, at most {@link MAX_ALTERNATIVES} of them. */
const expandBraces = (pattern: string): string[] => {
  let open = -1;
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern.charAt(i);
    if (c === "\\") i += 1;
    else if (c === "[") i = setEnd(pattern, i);
    else if (c === "{") {
      open = i;
      break;
    }
  }
  if (open === -1) return [pattern];
  const cuts: number[] = [open];
  let depth = 0;
  let close = -1;
  for (let i = open; i < pattern.length && close === -1; i += 1) {
    const c = pattern.charAt(i);
    if (c === "\\") i += 1;
    else if (c === "[") i = setEnd(pattern, i);
    else if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) close = i;
    } else if (c === "," && depth === 1) cuts.push(i);
  }
  if (close === -1) return bad(pattern, "a { with no closing }");
  cuts.push(close);
  const before = pattern.slice(0, open);
  const after = pattern.slice(close + 1);
  const out: string[] = [];
  for (let k = 0; k + 1 < cuts.length; k += 1) {
    for (const expanded of expandBraces(before + pattern.slice(cuts[k]! + 1, cuts[k + 1]) + after)) {
      out.push(expanded);
      if (out.length > MAX_ALTERNATIVES) return bad(pattern, `more than ${MAX_ALTERNATIVES} alternatives once its braces are expanded`);
    }
  }
  return out;
};

/** One brace-free pattern as segments. */
const parseAlternative = (pattern: string): Segment[] => {
  const segments: Segment[] = [];
  let items: Item[] = [];
  let start = 0;
  const finish = (end: number): void => {
    segments.push(pattern.slice(start, end) === "**" ? { globstar: true } : { globstar: false, items });
    items = [];
    start = end + 1;
  };
  const star = (): void => {
    if (items[items.length - 1]?.kind !== "star") items.push({ kind: "star" });
  };
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern.charAt(i);
    if (c === "/") finish(i);
    else if (c === "*") star();
    else if (c === "?") items.push({ kind: "any" });
    else if (c === "[") {
      const close = setEnd(pattern, i);
      const body = Array.from(pattern.slice(i + 1, close));
      const negated = body[0] === "!" || body[0] === "^";
      if (negated) body.shift();
      const ranges: [number, number][] = [];
      for (let k = 0; k < body.length; k += 1) {
        const lo = body[k]!.codePointAt(0)!;
        if (body[k + 1] === "-" && k + 2 < body.length) {
          ranges.push([lo, body[k + 2]!.codePointAt(0)!]);
          k += 2;
        } else ranges.push([lo, lo]);
      }
      items.push({ kind: "set", negated, ranges });
      i = close;
    } else if (c === "\\" && i + 1 < pattern.length) {
      const next = pattern.codePointAt(i + 1)!;
      items.push({ kind: "char", c: next });
      i += next > 0xffff ? 2 : 1;
    } else {
      const code = pattern.codePointAt(i)!;
      items.push({ kind: "char", c: code });
      if (code > 0xffff) i += 1;
    }
  }
  finish(pattern.length);
  return segments;
};

const one = (item: Item, c: number): boolean => {
  switch (item.kind) {
    case "char":
      return item.c === c;
    case "any":
      return true;
    case "set": {
      const inside = item.ranges.some(([lo, hi]) => c >= lo && c <= hi);
      return inside !== item.negated;
    }
    case "star":
      return false;
  }
};

/** One segment against one pattern segment: the scan that, at a mismatch, retries from the last `*` with one more character eaten. */
const segmentMatches = (items: readonly Item[], text: readonly number[]): boolean => {
  let t = 0;
  let s = 0;
  let starAt = -1;
  let starFrom = 0;
  while (s < text.length) {
    const item = items[t];
    if (item?.kind === "star") {
      starAt = t;
      starFrom = s;
      t += 1;
    } else if (item !== undefined && one(item, text[s]!)) {
      t += 1;
      s += 1;
    } else if (starAt !== -1) {
      starFrom += 1;
      s = starFrom;
      t = starAt + 1;
    } else return false;
  }
  while (items[t]?.kind === "star") t += 1;
  return t === items.length;
};

const matchSegments = (segments: readonly Segment[], parts: readonly (readonly number[])[]): boolean => {
  const width = parts.length + 1;
  // reach[p * width + s]: segments p.. match the path's segments s..
  const reach = new Uint8Array((segments.length + 1) * width);
  reach[segments.length * width + parts.length] = 1;
  for (let p = segments.length - 1; p >= 0; p -= 1) {
    const segment = segments[p]!;
    for (let s = parts.length; s >= 0; s -= 1) {
      let ok: boolean;
      if (segment.globstar) {
        ok = p === segments.length - 1 ? s < parts.length : reach[(p + 1) * width + s] === 1 || (s < parts.length && reach[p * width + s + 1] === 1);
      } else ok = s < parts.length && reach[(p + 1) * width + s + 1] === 1 && segmentMatches(segment.items, parts[s]!);
      if (ok) reach[p * width + s] = 1;
    }
  }
  return reach[0] === 1;
};

/** A glob compiled, or an input error for one that is too long, unclosed or expands to too many alternatives. */
export const compileGlob = (pattern: string): ((path: string) => boolean) => {
  if (pattern.length > MAX_PATTERN) return fail(inputError(`a glob may be at most ${MAX_PATTERN} characters`));
  const alternatives = expandBraces(pattern.normalize("NFC")).map(parseAlternative);
  return (path) => {
    const parts = path
      .normalize("NFC")
      .split("/")
      .map((part) => Array.from(part, (ch) => ch.codePointAt(0)!));
    return alternatives.some((segments) => matchSegments(segments, parts));
  };
};

/** Whether one glob matches a whole path. */
export const globMatch = (pattern: string, path: string): boolean => compileGlob(pattern)(path);

/** A test for a list of globs: true for any path one of them matches, and for every path when the list is empty. */
export const globMatcher = (patterns: readonly string[]): ((path: string) => boolean) => {
  const wanted = patterns.map((p) => p.trim()).filter((p) => p !== "");
  if (wanted.length === 0) return () => true;
  const tests = wanted.map(compileGlob);
  return (path) => tests.some((test) => test(path));
};

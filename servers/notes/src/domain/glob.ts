import { MAX_PATH } from "./path.js";

/**
 * The path patterns a layer's `indexes` list uses. `*` is any run of
 * characters inside one folder level, `?` one character, and `**`, as a whole
 * segment, any number of folder levels: a pattern ending in `/**` is everything
 * under that folder, and one with `/**` in the middle, such as notes then ** then
 * index.md, matches at any depth below it, directly under it included. Everything else
 * is literal, and `[`, `]`, `{` and `}` are reserved so they can get a meaning later.
 */
export const globProblem = (glob: string): string | undefined => {
  if (glob === "") return "the pattern is empty";
  if (glob.length > MAX_PATH) return `the pattern is longer than ${MAX_PATH} characters`;
  if (glob.includes("\\")) return "the pattern must use / and no backslash";
  if (glob.includes("\u0000")) return "the pattern has a NUL character";
  if (/[[\]{}]/u.test(glob)) return "the pattern uses [ ] { } , which are reserved: only * ? and ** (a whole folder level) are special";
  if (glob.startsWith("/")) return "the pattern must be relative: no leading /";
  const segments = glob.split("/");
  if (segments.some((s) => s === "")) return "the pattern has an empty segment (a // or a trailing /)";
  if (segments.some((s) => s === "." || s === "..")) return "the pattern has a . or .. segment";
  if (segments.some((s) => s.includes("**") && s !== "**")) return "** must be a whole folder level, such as notes/**/index.md";
  return undefined;
};

const escape = (text: string): string => text.replace(/[.+^${}()|[\]\\]/gu, "\\$&");

const compiled = new Map<string, RegExp>();

const compile = (glob: string): RegExp => {
  const known = compiled.get(glob);
  if (known !== undefined) return known;
  const made = build(glob);
  compiled.set(glob, made);
  return made;
};

const build = (glob: string): RegExp => {
  const segments = glob.split("/");
  const parts = segments.map((segment, i) => {
    const last = i === segments.length - 1;
    if (segment === "**") return last ? ".+" : "(?:[^/]+/)*";
    const body = [...segment].map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : escape(c))).join("");
    return last ? body : `${body}/`;
  });
  return new RegExp(`^${parts.join("")}$`, "u");
};

/** Whether a path matches any of the patterns (each already checked with `globProblem`). */
export const matchesAny = (globs: readonly string[], path: string): boolean => globs.some((g) => compile(g).test(path));

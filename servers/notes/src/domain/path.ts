/** A note's path: relative, POSIX, ending in .md. */
export const MAX_PATH = 512;

/** Why a path is not usable, or undefined when it is. */
export const pathProblem = (path: unknown): string | undefined => {
  if (typeof path !== "string") return "the path must be text";
  if (path === "") return "the path is empty";
  if (path.length > MAX_PATH) return `the path is longer than ${MAX_PATH} characters`;
  if (path.includes("\\")) return "the path must use / and no backslash";
  if (path.includes("\u0000")) return "the path has a NUL character";
  if (hasLoneSurrogate(path)) return "the path is not valid text";
  if (path.startsWith("/")) return "the path must be relative: no leading /";
  if (!path.endsWith(".md")) return "the path must end in .md";
  const segments = path.split("/");
  if (segments.some((s) => s === "")) return "the path has an empty segment (a // or a trailing /)";
  if (segments.some((s) => s === ".." || s === ".")) return "the path has a . or .. segment";
  return undefined;
};

/** A prefix is the start of a path: the same rules, minus the ending. An empty prefix is every path. */
export const prefixProblem = (prefix: unknown): string | undefined => {
  if (typeof prefix !== "string") return "the prefix must be text";
  if (prefix === "") return undefined;
  if (prefix.length > MAX_PATH) return `the prefix is longer than ${MAX_PATH} characters`;
  if (prefix.includes("\\")) return "the prefix must use / and no backslash";
  if (prefix.includes("\u0000") || hasLoneSurrogate(prefix)) return "the prefix is not valid text";
  if (prefix.startsWith("/")) return "the prefix must be relative: no leading /";
  if (prefix.split("/").some((s) => s === ".." || s === ".")) return "the prefix has a . or .. segment";
  return undefined;
};

/** The file name without its folder and its .md: what a link may name a note by. */
export const stemOf = (path: string): string => {
  const file = path.slice(path.lastIndexOf("/") + 1);
  return file.endsWith(".md") ? file.slice(0, -3) : file;
};

/** Whether a text has an unpaired surrogate, which is not valid UTF-8 text and which a client's JSON may carry. */
export const hasLoneSurrogate = (text: string): boolean => /\p{Surrogate}/u.test(text);

/** A full sync names a folder: a non-empty prefix ends in /, so notes/ does not also take notes-old/. An empty prefix is the whole layer. */
export const folderPrefixProblem = (prefix: string): string | undefined =>
  prefix === "" || prefix.endsWith("/") ? undefined : "a prefix that is not empty must end in / (a folder such as notes/), or notes/a.md would sweep up notes-old/b.md";

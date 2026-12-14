import { splitFrontmatter } from "./frontmatter.js";
import { pathProblem } from "./path.js";

/** One line of an index note that points at a note: a list item with a link to a .md file. */
export type IndexEntry = {
  /** The text of the nearest `##` heading above the item, or "" when there is none. */
  readonly section: string;
  /** 1 for the first entry of the index note, then counting up. */
  readonly position: number;
  /** The link text. */
  readonly title: string;
  /** The note it points at, as a path in the layer. */
  readonly target: string;
  /** The link destination as written, before it was resolved. */
  readonly href: string;
  /** The text after the link, without its leading `:`, `-`, en or em dash and spaces; null when nothing follows. */
  readonly hook: string | null;
  /** The whole line as written, without its line ending. */
  readonly line: string;
};

const ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(.*)$/u;
const HEADING = /^ {0,3}##(?!#)[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/u;
const EMPTY_HEADING = /^ {0,3}##[ \t]*$/u;
const FENCE = /^[ \t]*(`{3,}|~{3,})/u;
/** [title](href "optional title"): the title may hold escapes and one level of brackets; the href is <...> or a run with balanced parentheses. */
const LINK = /(?<!!)\[((?:[^[\]\\]|\\.|\[[^[\]]*\])+)\]\(\s*(<[^<>\n]*>|[^\s()<>]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/gdu;
const CODE_SPAN = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/gu;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/u;

/** The text with every code span replaced by filler of the same length, so a link inside one is not found and indexes stay the same. */
const withoutCode = (text: string): string => text.replace(CODE_SPAN, (span) => "\u0001".repeat(span.length));

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/**
 * The layer path a link destination names, resolved against the index note's
 * folder, or undefined when it is not a note of this layer: a URL, an
 * anchor, a file that is not .md, a path that climbs out of the layer.
 */
export const resolveHref = (indexPath: string, href: string): string | undefined => {
  const raw = href.startsWith("<") && href.endsWith(">") ? href.slice(1, -1) : href;
  if (raw === "" || raw.startsWith("#") || raw.startsWith("//") || SCHEME.test(raw)) return undefined;
  const file = decode(raw.replace(/[#?].*$/su, ""));
  if (file === "" || file.includes("\\") || !file.endsWith(".md")) return undefined;
  const folder = indexPath.split("/").slice(0, -1);
  const stack: string[] = file.startsWith("/") ? [] : folder;
  const out = [...stack];
  for (const segment of file.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return undefined;
      out.pop();
    } else out.push(segment);
  }
  const path = out.join("/");
  return pathProblem(path) === undefined ? path : undefined;
};

const unescape = (text: string): string => text.replace(/\\([\\`*_{}[\]()#+\-.!<>~|"'])/gu, "$1");

const hookOf = (rest: string): string | null => {
  const hook = rest.replace(/^[\s:\u002d\u2013\u2014]+/u, "").trimEnd();
  return hook === "" ? null : hook;
};

/** The width of a line's leading whitespace, a tab counting as four columns. */
const indentOf = (line: string): number => {
  let width = 0;
  for (const c of line) {
    if (c === " ") width += 1;
    else if (c === "\t") width += 4;
    else break;
  }
  return width;
};

/** The line with each HTML comment on it blanked to spaces; `open` says whether one is still open at the line's end. */
const withoutComments = (line: string, open: boolean): { readonly text: string; readonly open: boolean } => {
  let text = line;
  let blankFrom = open ? 0 : -1;
  let searchFrom = 0;
  for (;;) {
    if (blankFrom === -1) {
      const start = withoutCode(text).indexOf("<!--", searchFrom);
      if (start === -1) return { text, open: false };
      blankFrom = start;
      searchFrom = start + 4;
    }
    const end = text.indexOf("-->", searchFrom);
    const stop = end === -1 ? text.length : end + 3;
    text = text.slice(0, blankFrom) + " ".repeat(stop - blankFrom) + text.slice(stop);
    if (end === -1) return { text, open: true };
    searchFrom = stop;
    blankFrom = -1;
  }
};

/**
 * The entries of an index note: each list item (at any depth) whose first link
 * points at a .md note of the layer. A pure function of the note's path and text.
 *
 * - Only `##` headings set the section; `#` and `###` or deeper do not.
 * - Fenced code blocks, indented code blocks, code spans, HTML comments and a
 *   frontmatter block are not read. An indented code block is a run of lines
 *   indented four columns or more, after a blank line and outside a list: inside
 *   a list the same indentation is a nested item, and right after a paragraph line
 *   it is part of the paragraph.
 * - A list item with several links is one entry, for its first link to a note; the
 *   rest of its line is the hook. Items whose links are all URLs, anchors, images
 *   or non-.md files give no entry, and neither does a link with no text.
 * - The title is the link text as written, a code span in it included.
 * - A `#fragment` or `?query` on the destination is dropped, `%20` and the like are decoded.
 * - Only the item's own line is read: continuation lines are not part of the hook.
 */
export const parseIndex = (indexPath: string, content: string): readonly IndexEntry[] => {
  const entries: IndexEntry[] = [];
  let section = "";
  let fence: string | undefined;
  let comment = false;
  let indentedCode = false;
  let listOpen = false;
  let previousBlank = true;
  for (const raw of splitFrontmatter(content).body.split(/\r?\n/u)) {
    if (fence !== undefined) {
      const marker = FENCE.exec(raw)?.[1];
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && raw.trim() === marker) fence = undefined;
      continue;
    }
    const stripped = withoutComments(raw, comment);
    const line = comment ? stripped.text.trimStart() : stripped.text;
    comment = stripped.open;
    if (line.trim() === "") {
      previousBlank = true;
      continue;
    }
    const indent = indentOf(line);
    if (indentedCode && indent >= 4) continue;
    indentedCode = false;
    if (indent >= 4 && !listOpen) {
      // After a blank line this opens an indented code block; right after a paragraph line it only continues the paragraph.
      indentedCode = previousBlank;
      previousBlank = false;
      continue;
    }
    previousBlank = false;
    if (indent < 4) {
      const marker = FENCE.exec(line)?.[1];
      if (marker !== undefined) {
        fence = marker;
        listOpen = false;
        continue;
      }
      const heading = HEADING.exec(line);
      if (heading !== null) {
        section = (heading[1] ?? "").trim();
        listOpen = false;
        continue;
      }
      if (EMPTY_HEADING.test(line)) {
        section = "";
        listOpen = false;
        continue;
      }
    }
    const item = ITEM.exec(line)?.[1];
    if (item === undefined) {
      if (indent < 2) listOpen = false;
      continue;
    }
    listOpen = true;
    const text = withoutCode(item);
    for (const match of text.matchAll(LINK)) {
      const [titleStart, titleEnd] = match.indices?.[1] ?? [0, 0];
      const [hrefStart, hrefEnd] = match.indices?.[2] ?? [0, 0];
      const href = item.slice(hrefStart, hrefEnd);
      const target = resolveHref(indexPath, href);
      const title = unescape(item.slice(titleStart, titleEnd).trim());
      if (target === undefined || title === "") continue;
      entries.push({ section, position: entries.length + 1, title, target, href, hook: hookOf(item.slice(match.index + match[0].length)), line: raw });
      break;
    }
  }
  return entries;
};

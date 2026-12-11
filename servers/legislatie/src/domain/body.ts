import type { ChildNode, Element } from "domhandler";
import { isTag, isText } from "domhandler";

import { childWithClass, classesOf, collapse, elementChildren, hasClass, isPlaceholder, leadingText, textOf } from "./dom.js";

/**
 * The body of an article, an annex or a note as the portal marks it up, turned into plain lines.
 *
 * The markup nests blocks (S_PAR, S_ALN, S_LIT, S_PCT, S_LIN, S_BLC, S_CIT ...), each with a title that is its
 * marker ("(1)", "a)", "1.", "-") and a body that holds its text and the blocks under it. One block is one line;
 * a block under a block that wrote a line of its own is indented two spaces more. Two things in the markup are
 * not text of the act and are collected apart as notes: S_NTA ("Notă") blocks, and the portal's own annotations
 * "(la 01-01-2025, Alineatul (1) ... a fost modificat de ...)", which sit in a paragraph nested in the amended one.
 */

export type Line = { readonly level: number; readonly text: string };

export type Body = {
  /** The marginal heading, "" when the article has none. */
  readonly heading: string;
  readonly lines: readonly Line[];
  /** Notes in document order. */
  readonly notes: readonly string[];
};

/** The lines as text: one per line, two spaces of indent per level. */
export const renderLines = (lines: readonly Line[]): string => lines.map((line) => `${"  ".repeat(line.level)}${line.text}`).join("\n");

type Sink = { readonly lines: Line[]; readonly notes: string[] };

const ANNOTATION = /^\s*\(la \d{2}-\d{2}-\d{4}\b/;
/** A block class: S_ALN, S_LIT, S_PAR, S_BLC, S_CIT ... (three letters), and the two that name a paragraph of a longer block. */
const BLOCK_CLASS = /^(?:S_[A-Z]{3}|S_NTA_PAR|S_SMN_PAR|A_PAR)$/;
/** Three-letter classes that are inline. */
const INLINE_CLASSES = new Set(["S_LGI"]);

type Kind = "skip" | "break" | "note" | "table" | "block" | "inline";

const blockClassOf = (element: Element): string | undefined => classesOf(element).find((name) => BLOCK_CLASS.test(name) && !INLINE_CLASSES.has(name));

const kindOf = (element: Element): Kind => {
  const name = element.name;
  if (name === "br") return "break";
  if (name === "table") return "table";
  if (name === "script" || name === "style" || name === "head") return "skip";
  if (isPlaceholder(element)) return "skip";
  const block = blockClassOf(element);
  if (block === "S_NTA") return "note";
  if (block === "S_PRE") return "skip";
  if (block === "S_PAR" && ANNOTATION.test(leadingText(element, 24))) return "note";
  return block === undefined ? "inline" : "block";
};

/** True when the element is a block of the act that makes lines: not skipped, not a note. */
export const isContent = (node: ChildNode): boolean => {
  if (isText(node)) return collapse(node.data) !== "";
  if (!isTag(node)) return false;
  const kind = kindOf(node);
  if (kind === "skip" || kind === "break" || kind === "note") return false;
  return kind !== "inline" || textOf(node) !== "";
};

const noteText = (element: Element): string => {
  const sink: Sink = { lines: [], notes: [] };
  if (hasClass(element, "S_NTA")) {
    const content = element.children.filter((child) => !(isTag(child) && (hasClass(child, "S_NTA_TTL") || isPlaceholder(child))));
    walk(content, 0, sink, "");
  } else {
    emitBlock(element, 0, sink);
  }
  return renderLines(sink.lines);
};

const emitTable = (table: Element, level: number, sink: Sink): void => {
  const rows = (parent: Element): readonly Element[] =>
    elementChildren(parent).flatMap((child) => (child.name === "tr" ? [child] : child.name === "tbody" || child.name === "thead" || child.name === "tfoot" ? rows(child) : []));
  for (const row of rows(table)) {
    const cells = elementChildren(row)
      .filter((cell) => cell.name === "td" || cell.name === "th")
      .map((cell) => textOf(cell));
    if (cells.some((cell) => cell !== "")) sink.lines.push({ level, text: cells.join(" | ") });
  }
};

/** Walks the children in order, buffering text and flushing it as a line before each block. */
const walk = (children: readonly ChildNode[], level: number, sink: Sink, marker: string): void => {
  let buffer = marker;
  let produced = false;
  const flush = (): void => {
    const text = collapse(buffer);
    buffer = "";
    if (text === "") return;
    sink.lines.push({ level, text });
    produced = true;
  };
  const visit = (node: ChildNode): void => {
    if (isText(node)) {
      buffer += node.data;
      return;
    }
    if (!isTag(node)) return;
    switch (kindOf(node)) {
      case "skip":
        return;
      case "break":
        buffer += " ";
        return;
      case "note": {
        const text = noteText(node);
        if (text !== "") sink.notes.push(text);
        return;
      }
      case "table":
        flush();
        emitTable(node, produced ? level + 1 : level, sink);
        return;
      case "block":
        flush();
        emitBlock(node, produced ? level + 1 : level, sink);
        return;
      case "inline":
        for (const child of node.children) visit(child);
        return;
    }
  };
  for (const child of children) visit(child);
  flush();
};

/** A titled block: its marker (title, then name when it has one) opens its first line, then its body. */
const emitBlock = (element: Element, level: number, sink: Sink): void => {
  const block = blockClassOf(element) ?? "";
  const title = childWithClass(element, `${block}_TTL`);
  const name = childWithClass(element, `${block}_DEN`);
  const body = childWithClass(element, `${block}_BDY`);
  const marker = [title === undefined ? "" : textOf(title), name === undefined ? "" : textOf(name)].filter((part) => part !== "").join(" ");
  const children = body !== undefined ? body.children : element.children.filter((child) => !(isTag(child) && (child === title || child === name)));
  walk(children, level, sink, marker === "" ? "" : `${marker} `);
};

/** The lines and notes of some children, at indent level 0, without looking for a heading. */
export const linesOf = (children: readonly ChildNode[]): { readonly lines: readonly Line[]; readonly notes: readonly string[] } => {
  const sink: Sink = { lines: [], notes: [] };
  walk(children, 0, sink, "");
  return sink;
};

type Heading = { readonly heading: string; readonly notes: readonly string[]; readonly rest: readonly ChildNode[] };

/**
 * The portal writes the marginal heading of an article ("Definiții") as the first paragraph of its body, the
 * S_ART_DEN being empty. That paragraph is a heading when nothing but itself is in its way: it is the first
 * thing in the body (notes aside), it is a single line, and (when `needsMore`) something else follows it, so
 * that the one paragraph of an article such as "Abrogat." stays its text.
 */
export const takeHeading = (children: readonly ChildNode[], needsMore: boolean): Heading | undefined => {
  const first = children.findIndex(isContent);
  if (first < 0) return undefined;
  const candidate = children[first];
  if (candidate === undefined || !isTag(candidate) || kindOf(candidate) !== "block" || blockClassOf(candidate) !== "S_PAR") return undefined;
  if (needsMore && !children.slice(first + 1).some(isContent)) return undefined;
  const sink: Sink = { lines: [], notes: [] };
  emitBlock(candidate, 0, sink);
  const only = sink.lines[0];
  if (sink.lines.length !== 1 || only === undefined) return undefined;
  return { heading: only.text, notes: sink.notes, rest: children.filter((_, index) => index !== first) };
};

/** An article's body: its heading (the S_ART_DEN's text when it has one), its lines and its notes. */
export const articleBody = (children: readonly ChildNode[], denText: string): Body => {
  const found = denText === "" ? takeHeading(children, true) : undefined;
  const sink: Sink = { lines: [], notes: [...(found?.notes ?? [])] };
  walk(found?.rest ?? children, 0, sink, "");
  return { heading: denText !== "" ? denText : (found?.heading ?? ""), lines: sink.lines, notes: sink.notes };
};

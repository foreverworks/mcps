import type { ChildNode, Element } from "domhandler";
import { isTag, isText } from "domhandler";

import { childWithClass, classesOf, collapse, elementChildren, findElement, hasClass, isPlaceholder, leadingText, textOf } from "./dom.js";

/**
 * The body of an article, an annex or a note as the portal marks it up, turned into plain lines.
 *
 * The markup nests blocks (S_PAR, S_ALN, S_LIT, S_PCT, S_LIN, S_BLC, S_CIT ...), each with a title that is its
 * marker ("(1)", "a)", "1.", "-") and a body that holds its text and the blocks under it. One block is one line;
 * a block under a block that wrote a line of its own is indented two spaces more. Two things in the markup are
 * not text of the act and are collected apart as notes: S_NTA ("Notă") blocks, and the portal's own annotations
 * "(la 01-01-2025, Alineatul (1) ... a fost modificat de ...)", which sit in a paragraph nested in the amended one.
 * A table is the exception to one block, one line: it is one Markdown table, a line per row, its merged cells
 * expanded into the grid they stand for (see emitTable).
 */

export type Line = { readonly level: number; readonly text: string };

/** The lines as text: one per line, two spaces of indent per level. */
export const renderLines = (lines: readonly Line[]): string => lines.map((line) => (line.text === "" ? "" : `${"  ".repeat(line.level)}${line.text}`)).join("\n");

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

/** A header deeper than this many rows is not read as one. */
const MAX_HEADER_ROWS = 4;

/** The most columns and rows one cell may claim: a page that asks for more is clamped, not trusted. */
const MAX_COLSPAN = 100;
const MAX_ROWSPAN = 1000;

type GridCell = {
  readonly text: string;
  /** The rows and columns the cell the slot belongs to covers. */
  readonly rowSpan: number;
  readonly colSpan: number;
  /** True in the slot where the cell starts (its top left), false in the slots it spills into. */
  readonly origin: boolean;
};

const EMPTY_SLOT: GridCell = { text: "", rowSpan: 1, colSpan: 1, origin: true };

/** A colspan or rowspan attribute ("" is common in the portal's markup) as a count of at least 1. */
const spanOf = (value: string | undefined, max: number): number => {
  const count = Number.parseInt(value ?? "", 10);
  return Number.isFinite(count) && count > 1 ? Math.min(count, max) : 1;
};

const rowsOf = (parent: Element): readonly Element[] =>
  elementChildren(parent).flatMap((child) => (child.name === "tr" ? [child] : child.name === "tbody" || child.name === "thead" || child.name === "tfoot" ? rowsOf(child) : []));

/** What a cell says, on one line: its blocks side by side. Notes inside it go to the sink's notes. */
const cellText = (cell: Element, sink: Sink): string => {
  const inner: Sink = { lines: [], notes: [] };
  walk(cell.children, 0, inner, "");
  sink.notes.push(...inner.notes);
  return collapse(inner.lines.map((line) => line.text).join(" "));
};

/**
 * The table as the grid a reader sees: every row as wide as the table, a cell that spans columns repeated in each,
 * a cell that spans rows carried down into each (so "2.1. vinuri liniștite" keeps the unit written once on "2.").
 */
const gridOf = (table: Element, sink: Sink): readonly (readonly GridCell[])[] => {
  const rows = rowsOf(table);
  const slots: (GridCell | undefined)[][] = rows.map(() => []);
  rows.forEach((row, r) => {
    const mine = slots[r] ?? [];
    let column = 0;
    for (const cell of elementChildren(row)) {
      if (cell.name !== "td" && cell.name !== "th") continue;
      while (mine[column] !== undefined) column++;
      const rowSpan = Math.min(spanOf(cell.attribs["rowspan"], MAX_ROWSPAN), rows.length - r);
      const colSpan = spanOf(cell.attribs["colspan"], MAX_COLSPAN);
      const text = cellText(cell, sink);
      for (let down = 0; down < rowSpan; down++) {
        const target = slots[r + down];
        if (target === undefined) continue;
        for (let across = 0; across < colSpan; across++) target[column + across] = { text, rowSpan, colSpan, origin: down === 0 && across === 0 };
      }
      column += colSpan;
    }
  });
  const width = Math.max(0, ...slots.map((row) => row.length));
  return slots.map((row) => Array.from({ length: width }, (_, column) => row[column] ?? EMPTY_SLOT));
};

const isBlank = (row: readonly GridCell[]): boolean => row.every((cell) => cell.text === "");

/** True for one text written across the whole width of the table: a caption or the title of a group of rows. */
const isBanner = (row: readonly GridCell[]): boolean => row.length > 1 && row.every((cell) => cell.text !== "" && cell.text === row[0]?.text && cell.colSpan === row.length);

/** A cell's backslashes are escaped with its pipes: `\\` before a pipe would otherwise undo the pipe's own escape and split the cell. */
const markdownRow = (cells: readonly string[]): string => `| ${cells.map((cell) => cell.replace(/[\\|]/g, "\\$&")).join(" | ")} |`;

/**
 * One table as a Markdown table, one line per row. The portal marks no header (no <th>): the header is the rows
 * the first row's cells reach down into (a cell that spans two rows is a header over two), flattened into one line
 * ("Acciza (lei/U.M.) / 2024"), and the first row alone when nothing spans. A title written across the whole table
 * becomes a line of its own before it; a banner in the middle keeps its text in the first column.
 */
const emitTable = (table: Element, level: number, sink: Sink): void => {
  const rows = gridOf(table, sink).filter((row) => !isBlank(row));
  // Two tables one after the other stay two: a blank line ends the first, or Markdown reads the second one's rows as its own.
  if (rows.length > 0 && sink.lines[sink.lines.length - 1]?.text.startsWith("| ") === true) sink.lines.push({ level, text: "" });
  const caption: string[] = [];
  while (rows.length > 1 && rows[0] !== undefined && isBanner(rows[0])) caption.push(rows.shift()?.[0]?.text ?? "");
  const first = rows[0];
  if (first === undefined) {
    for (const text of caption) sink.lines.push({ level, text });
    return;
  }
  let depth = Math.max(1, ...first.filter((cell) => cell.origin).map((cell) => cell.rowSpan));
  if (depth >= rows.length) depth = 1;
  const headerOf = (count: number): readonly string[] =>
    first.map((_, column) =>
      rows
        .slice(0, count)
        .map((row) => row[column]?.text ?? "")
        .filter((text) => text !== "")
        .filter((text, at, texts) => text !== texts[at - 1])
        .join(" / "),
    );
  // A header of several rows can leave a column unnamed (art. 77: the first two columns are named a row lower, "Venit brut lunar"): the rows that name it still are the header.
  if (depth > 1) {
    while (depth < MAX_HEADER_ROWS && depth < rows.length - 1) {
      const unnamed = headerOf(depth).flatMap((name, column) => (name === "" ? [column] : []));
      const row = rows[depth];
      if (row === undefined || !unnamed.some((column) => row[column] !== undefined && row[column].text !== "" && !/^\d/.test(row[column].text))) break;
      depth++;
    }
  }
  const header = headerOf(depth);
  const headerRows = rows.slice(0, depth);
  for (const text of caption) sink.lines.push({ level, text });
  sink.lines.push({ level, text: markdownRow(header) });
  sink.lines.push({ level, text: markdownRow(header.map(() => "---")) });
  for (const row of rows.slice(headerRows.length)) sink.lines.push({ level, text: markdownRow(isBanner(row) ? row.map((cell, column) => (column === 0 ? cell.text : "")) : row.map((cell) => cell.text)) });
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

/** Blocks that are the items of a list ("1.", "a)", "-"): what a lead-in such as "...următoarele principii:" introduces. */
const ITEM_CLASSES = new Set(["S_PCT", "S_LIT", "S_LIN"]);
const MARGINAL_ANNOTATION = /denumirea\s+marginal/i;

/** True when an annotation inside the paragraph says that the portal amended its "Denumirea marginală": the paragraph is a heading. */
const carriesMarginalAnnotation = (paragraph: Element): boolean =>
  findElement(paragraph.children, (element) => hasClass(element, "S_PAR") && ANNOTATION.test(leadingText(element, 24)) && MARGINAL_ANNOTATION.test(textOf(element))) !== undefined;

/**
 * The portal writes the marginal heading of an article ("Definiții") as the first paragraph of its body, the
 * S_ART_DEN being empty. That paragraph is a heading when nothing but itself is in its way: it is the first
 * thing in the body (notes aside), it is a single line, and (when `needsMore`) something else follows it, so
 * that the one paragraph of an article such as "Abrogat." stays its text.
 *
 * An article without a heading can open the same way, with a lead-in to a list ("Prevederile prezentei legi se
 * bazează pe următoarele principii:" and then the items "1.", "2."). That one is text: it ends with a colon and
 * the next block is a list item (S_PCT, S_LIT, S_LIN). Both conditions: a real heading may end with a colon (the
 * Fiscal Code's art. 157, "Baza de calcul ... salarii sau asimilate salariilor:") but is followed by the first
 * paragraph "(1)" (S_ALN) or a plain one, never by an item; and a heading the portal annotated as amended
 * ("Denumirea marginală a articolului ... a fost modificată") is one whatever follows. Checked on the 12 codes of
 * acts.ts on 2026-12-11: the rule changes five headings, all in the Codul insolvenței (arts. 4, 161, 165, 225, 311^1).
 */
export const takeHeading = (children: readonly ChildNode[], needsMore: boolean): Heading | undefined => {
  const first = children.findIndex(isContent);
  if (first < 0) return undefined;
  const candidate = children[first];
  if (candidate === undefined || !isTag(candidate) || kindOf(candidate) !== "block" || blockClassOf(candidate) !== "S_PAR") return undefined;
  const next = children.slice(first + 1).find(isContent);
  if (needsMore && next === undefined) return undefined;
  const sink: Sink = { lines: [], notes: [] };
  emitBlock(candidate, 0, sink);
  const only = sink.lines[0];
  if (sink.lines.length !== 1 || only === undefined) return undefined;
  const nextClass = next !== undefined && isTag(next) ? blockClassOf(next) : undefined;
  if (only.text.endsWith(":") && nextClass !== undefined && ITEM_CLASSES.has(nextClass) && !carriesMarginalAnnotation(candidate)) return undefined;
  return { heading: only.text, notes: sink.notes, rest: children.filter((_, index) => index !== first) };
};

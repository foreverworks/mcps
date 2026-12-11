import type { ChildNode, Element } from "domhandler";
import { isTag } from "domhandler";

import { linesOf, renderLines } from "./body.js";
import { childWithClass, classesOf, hasClass, textOf } from "./dom.js";
import type { Point } from "./types.js";

/**
 * The parts of a page that are not articles, divisions or annexes, read into points: what page.ts used to drop.
 *
 * What the pages look like (surveyed 2026-12-11 on the Normele metodologice of the Codul fiscal, HG 1/2016, doc
 * 174823; the Normele metodologice of 16 December 2025 on closing the budget year, doc 305726; and a Constitutional
 * Court decision, doc 196911):
 *
 * - A point is an S_PCT whose S_PCT_TTL is a number: "13.", "5^1.", "1.1." (the budget norms number by chapter).
 *   The norms number their points through each title (Titlul I has 1 to 6, Titlul II starts again at 1), under
 *   chapters and sections that mirror the Code's; a decision numbers its paragraphs through the whole act.
 * - A point's paragraphs are often not inside it: "1." with an empty body is followed by its "(1)" ... "(5)" as
 *   S_ALN siblings, and a plain S_PAR after "19." is its second paragraph. Everything up to the next point that is
 *   an S_ALN, S_LIT, S_LIN, S_PAR, S_BLC, S_CIT or a table belongs to the point before it.
 * - What else stands between points (a decision's centred "CURTEA," and "DECIDE:" blocks, A_ELEMENT_CENTER, and the
 *   paragraphs after them) is text of its own: no number, addressed by its position.
 * - The portal's annotations "(la 04-05-2017, Secţiunea 2^1 ... a fost completată ...)" sit as S_PAR before the
 *   first point of what they annotate; they are notes of the part that follows them.
 * - The Code article a point applies is named in its opening words, "(1) În aplicarea prevederilor art. 25 alin. (1)
 *   din Codul fiscal, ...", not in a heading: `appliesTo` reads it from there.
 */

const SUPERSCRIPTS: Readonly<Record<string, string>> = { "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9" };

/** "pct.", "punctul", "Pct", with the space after it. */
const PREFIX = /^(?:pct\.?|punct(?:ul)?)\s*/i;
const ARABIC = /^(\d+(?:\.\d+)*)\.?(?:\s*\^\s*(\d+)|([⁰¹²³⁴⁵⁶⁷⁸⁹]+))?\.?$/;
const ROMAN = /^([IVXLCDM]+)\.?(?:\s*\^\s*(\d+))?\.?$/;

const plain = (digits: string): string => digits.replace(/^0+(?=\d)/, "");

/**
 * The canonical number of a point in any way people write one ("13", "13.", "pct. 13", "5^1", "5¹", "1.1."): the
 * digits (dot-separated parts kept, as the budget norms' "1.10" is not "110"), then `^` and the insertion index.
 * Roman numerals in capitals ("IV") are kept as they are. Undefined when it is not a point number.
 */
export const pointNumber = (raw: string): string | undefined => {
  const text = raw.replace(/\s+/g, " ").trim().replace(PREFIX, "").trim();
  if (text === "" || text.length > 30) return undefined;
  const arabic = ARABIC.exec(text);
  if (arabic !== null) {
    const base = (arabic[1] ?? "").split(".").map(plain).join(".");
    const inserted = arabic[2] ?? (arabic[3] === undefined ? undefined : [...arabic[3]].map((char) => SUPERSCRIPTS[char] ?? "").join(""));
    return inserted === undefined ? base : `${base}^${plain(inserted)}`;
  }
  const roman = ROMAN.exec(text);
  if (roman !== null) return roman[2] === undefined ? (roman[1] ?? "") : `${roman[1]}^${plain(roman[2])}`;
  return undefined;
};

/** The number of an S_PCT element whose title is a point number; undefined for anything else. */
export const pointLabelOf = (element: Element): { readonly label: string; readonly number: string } | undefined => {
  if (!hasClass(element, "S_PCT")) return undefined;
  const title = childWithClass(element, "S_PCT_TTL");
  if (title === undefined) return undefined;
  const label = textOf(title);
  const number = pointNumber(label);
  return number === undefined ? undefined : { label, number };
};

/** Blocks that continue the point before them. */
const CONTINUING = new Set(["S_ALN", "S_LIT", "S_LIN", "S_PAR", "S_BLC", "S_CIT"]);

const continues = (element: Element): boolean => element.name === "table" || classesOf(element).some((name) => CONTINUING.has(name));

/** How long a heading between points can be. */
const MAX_HEADING = 200;

/**
 * A heading between points, written as a plain S_PAR ("Achiziții realizate de persoane fizice", the title of a
 * subsection the portal leaves unmarked): one short line with no closing punctuation, right before a point. Such a
 * paragraph opens a text of its own instead of ending the point before it.
 */
const isHeading = (block: Element, next: Element | undefined): boolean => {
  if (next === undefined || pointLabelOf(next) === undefined || !hasClass(block, "S_PAR")) return false;
  const { lines } = linesOf([block]);
  const only = lines[0]?.text ?? "";
  return lines.length === 1 && only.length <= MAX_HEADING && !/[.:;,]$/.test(only);
};

type Draft = { readonly kind: "point" | "text"; readonly label: string; readonly number: string; readonly nodes: ChildNode[] };

/** What a point says apart from its number: its body, or its children but the title. */
const pointContent = (element: Element): readonly ChildNode[] => {
  const body = childWithClass(element, "S_PCT_BDY");
  if (body !== undefined) return body.children;
  const title = childWithClass(element, "S_PCT_TTL");
  return element.children.filter((child) => child !== title);
};

/** A point or text without its position yet: page.ts numbers them once the page is read. */
export type PointDraft = Omit<Point, "ordinal">;

/**
 * Consecutive blocks of one division (or of the act) that are not articles, divisions or annexes, as points and
 * texts. A part that makes no line (an annotation alone) gives its notes to the part after it, else to the one
 * before it; with neither, they are dropped.
 */
export const pointsOf = (blocks: readonly Element[], path: readonly string[]): readonly PointDraft[] => {
  const drafts: Draft[] = [];
  blocks.forEach((block, index) => {
    const numbered = pointLabelOf(block);
    const current = drafts[drafts.length - 1];
    if (numbered !== undefined) drafts.push({ kind: "point", label: numbered.label, number: numbered.number, nodes: [...pointContent(block)] });
    else if (current !== undefined && (current.kind === "text" || (continues(block) && !isHeading(block, blocks[index + 1])))) current.nodes.push(block);
    else drafts.push({ kind: "text", label: "", number: "", nodes: [block] });
  });
  const out: { kind: "point" | "text"; label: string; number: string; text: string; notes: string[]; path: readonly string[] }[] = [];
  let carried: string[] = [];
  for (const draft of drafts) {
    const { lines, notes } = linesOf(draft.nodes);
    // A text with no letter or digit (a rule of dashes under the last point) is not a part of the act.
    if (draft.kind === "text" && !lines.some((line) => /[\p{L}\p{N}]/u.test(line.text))) {
      carried.push(...notes);
      continue;
    }
    out.push({ kind: draft.kind, label: draft.label, number: draft.number, text: renderLines(lines), notes: [...carried, ...notes], path });
    carried = [];
  }
  const last = out[out.length - 1];
  if (carried.length > 0 && last !== undefined) last.notes.push(...carried);
  return out;
};

/** How far into a point's first line the provision it applies is looked for. */
const OPENING = 250;
const PROVISION = /\b((?:art\.|articolul|articolele)\s*\d[^,;:]*?)\s+din\s+([^,;:()]+)/iu;
const MAX_NAME_WORDS = 8;

/**
 * The provision a point's opening words name ("art. 25 alin. (1) din Codul fiscal"): the first article reference,
 * with the act after its "din", in the first 250 characters of its first line. The norms open almost every point so
 * ("În aplicarea prevederilor art. 25 alin. (1) din Codul fiscal, ...", "Intră sub incidența art. 18 din Codul
 * fiscal ..."): measured on 2026-12-11, 444 of the 671 points of HG 1/2016 name one, and 41 of the rest are "Abrogat.".
 * The act's name runs to the first comma, at most eight words. Undefined when the opening names no article.
 */
export const appliesTo = (point: Pick<Point, "text">): string | undefined => {
  const first = (point.text.split("\n", 1)[0] ?? "").slice(0, OPENING);
  const found = PROVISION.exec(first);
  if (found === null) return undefined;
  // The act's name ends at the end of its sentence ("din Codul fiscal. Pentru un mijloc fix ...").
  const words = ((found[2] ?? "").split(/\.\s+(?=\p{Lu})/u, 1)[0] ?? "").trim().split(/\s+/);
  const name = words.length > MAX_NAME_WORDS ? `${words.slice(0, MAX_NAME_WORDS).join(" ")} …` : words.join(" ").replace(/\.$/, "");
  return `${(found[1] ?? "").replace(/\s+/g, " ").trim()} din ${name}`;
};

/** The article numbers a provision names: "art. 25 alin. (1) și art. 26^1" gives 25 and 26^1. */
export const articlesNamed = (provision: string): readonly string[] => {
  const found: string[] = [];
  for (const match of provision.matchAll(/\bart(?:\.|icolul|icolele)\s*(\d+)(?:\s*\^\s*(\d+)|([¹²³⁴⁵⁶⁷⁸⁹⁰]+))?/giu)) {
    const inserted = match[2] ?? (match[3] === undefined ? undefined : [...match[3]].map((char) => SUPERSCRIPTS[char] ?? "").join(""));
    const number = inserted === undefined ? plain(match[1] ?? "") : `${plain(match[1] ?? "")}^${plain(inserted)}`;
    if (!found.includes(number)) found.push(number);
  }
  return found;
};

/** True when an element is a numbered point: it never belongs to the enacting formula. */
export const isPoint = (node: ChildNode): boolean => isTag(node) && pointLabelOf(node) !== undefined;

import { fail, inputError } from "./errors.js";
import { pageOfText } from "./parts.js";
import type { LegalDocument } from "./types.js";

/**
 * A whole act a page at a time, for a reader that keeps a copy of it (an index, a mirror): the preamble, every
 * article, every point and passage outside the articles, every annex, in that order. A page holds whole parts while
 * they fit; a part longer than a page is split at lines and its pieces say where they start. Where to go on is a
 * position, which the tool hands out as an opaque cursor.
 */

/** The four runs of an act, in the order an export reads them. */
export const SECTIONS = ["preamble", "articles", "points", "annexes"] as const;
export type Section = (typeof SECTIONS)[number];

/** Where an export stands: the part `index` of `section`, from character `offset` of its text. */
export type ExportPosition = { readonly section: Section; readonly index: number; readonly offset: number };

export const START: ExportPosition = { section: "preamble", index: 0, offset: 0 };

/** One part of the act, or a piece of one. */
export type ExportItem = {
  readonly kind: "preamble" | "article" | "point" | "text" | "annex";
  readonly label: string;
  /** An article's or a point's canonical number. */
  readonly number: string | undefined;
  /** An article's heading. */
  readonly heading: string | undefined;
  /** An annex's name. */
  readonly name: string | undefined;
  /** A point's or passage's position (read_points' #n), an annex's number (read_annex's annex), from 1. */
  readonly position: number | undefined;
  readonly path: readonly string[];
  /** Where this piece starts in the part's text: 0 for a whole part or its first piece. */
  readonly offset: number;
  /** The length of the part's whole text. */
  readonly chars: number;
  readonly text: string;
  /** The amendment notes, with the first piece, when asked for. */
  readonly notes: readonly string[] | undefined;
  /** The part goes on in the next page. */
  readonly continues: boolean;
};

export type ExportLimits = { readonly maxItems: number; readonly maxChars: number; readonly notes: boolean };

export type ExportPage = { readonly items: readonly ExportItem[]; readonly next: ExportPosition | undefined };

type Part = Omit<ExportItem, "offset" | "chars" | "text" | "notes" | "continues"> & { readonly text: string; readonly notes: readonly string[] };

const partsOf = (doc: LegalDocument, section: Section): readonly Part[] => {
  switch (section) {
    case "preamble":
      return doc.preamble === ""
        ? []
        : [{ kind: "preamble", label: "Preamble", number: undefined, heading: undefined, name: undefined, position: undefined, path: [], text: doc.preamble, notes: [] }];
    case "articles":
      return doc.articles.map((a) => ({ kind: "article", label: a.label, number: a.number, heading: a.heading, name: undefined, position: undefined, path: a.path, text: a.text, notes: a.notes }));
    case "points":
      return doc.points.map((p) => ({
        kind: p.kind,
        label: p.label,
        number: p.kind === "point" ? p.number : undefined,
        heading: undefined,
        name: undefined,
        position: p.ordinal + 1,
        path: p.path,
        text: p.text,
        notes: p.notes,
      }));
    case "annexes":
      return doc.annexes.map((x, at) => ({ kind: "annex", label: x.label, number: undefined, heading: undefined, name: x.name === "" ? undefined : x.name, position: at + 1, path: x.path, text: x.text, notes: x.notes }));
  }
};

const notesSize = (notes: readonly string[]): number => notes.reduce((sum, note) => sum + note.length, 0);

/** How many parts each section has: what a cursor's index is checked against. */
export const sectionSizes = (doc: LegalDocument): Readonly<Record<Section, number>> => ({
  preamble: doc.preamble === "" ? 0 : 1,
  articles: doc.articles.length,
  points: doc.points.length,
  annexes: doc.annexes.length,
});

/**
 * One page of the act from `from`: whole parts while at most `maxItems` and `maxChars` (text, and notes when sent)
 * fit; a part that does not fit in what is left of a page starts the next one, and a part longer than a whole page
 * is split at lines, a page per piece. `next` is undefined after the last part.
 */
export const exportPage = (doc: LegalDocument, from: ExportPosition, limits: ExportLimits): ExportPage => {
  const sizes = sectionSizes(doc);
  const first = SECTIONS.indexOf(from.section);
  if (first < 0 || from.index < 0 || (from.index > 0 && from.index >= sizes[from.section]) || from.offset < 0) {
    return fail(inputError("the cursor does not point into this act: start the export again without a cursor"));
  }
  const items: ExportItem[] = [];
  let used = 0;
  for (let s = first; s < SECTIONS.length; s++) {
    const section = SECTIONS[s] as Section;
    const parts = partsOf(doc, section);
    for (let index = s === first ? from.index : 0; index < parts.length; index++) {
      const part = parts[index] as Part;
      const offset = s === first && index === from.index ? from.offset : 0;
      if (offset > 0 && offset >= part.text.length) return fail(inputError("the cursor does not point into this act: start the export again without a cursor"));
      const here: ExportPosition = { section, index, offset };
      if (items.length >= limits.maxItems) return { items, next: here };
      const notes = limits.notes && offset === 0 ? part.notes : [];
      const rest = part.text.length - offset;
      const size = rest + notesSize(notes);
      if (used + size <= limits.maxChars) {
        items.push({ ...part, offset, chars: part.text.length, text: part.text.slice(offset), notes: limits.notes && offset === 0 ? [...notes] : undefined, continues: false });
        used += size;
        continue;
      }
      // Too big for what is left: a page that already holds parts ends here; an empty one takes a piece of it.
      if (items.length > 0) return { items, next: here };
      // Notes larger than a page (rare) still come whole with the first piece; the text then gets half a page.
      const room = Math.max(Math.floor(limits.maxChars / 2), limits.maxChars - notesSize(notes));
      const page = pageOfText(part.text, offset, room);
      items.push({ ...part, offset, chars: part.text.length, text: page.text, notes: limits.notes && offset === 0 ? [...notes] : undefined, continues: page.next !== undefined });
      if (page.next !== undefined) return { items, next: { section, index, offset: page.next } };
      used += page.text.length + notesSize(notes);
    }
  }
  return { items, next: undefined };
};

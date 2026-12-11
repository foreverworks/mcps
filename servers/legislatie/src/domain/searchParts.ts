import type { LegalDocument } from "./types.js";

/**
 * What is not an article, as search sees it: the points and passages of text (the Normele metodologice, a decision)
 * and the annexes. search.ts ranks these beside the articles in one index. An annex is searched a window of lines at
 * a time, since one annex can be 400,000 characters (the Codul de procedură fiscală's): a hit names the window's
 * offset, which read_annex takes.
 */

/** Where a part is, as the readers take it. */
export type PartPlace =
  | { readonly kind: "point" | "text"; readonly position: number; readonly number: string; readonly label: string; readonly path: readonly string[] }
  | { readonly kind: "annex"; readonly annex: number; readonly offset: number; readonly label: string; readonly name: string; readonly path: readonly string[] };

/** A part as a search sees it: the text to match, and where it is. */
export type SearchablePart = { readonly place: PartPlace; readonly heading: string; readonly text: string; readonly notes: string };

/** How many characters of an annex a window holds, at most; a window ends at a line. */
export const ANNEX_WINDOW = 3_000;

/** An annex's text as windows of whole lines, each with the offset it starts at. */
const windowsOf = (text: string): readonly { readonly offset: number; readonly text: string }[] => {
  const out: { offset: number; text: string }[] = [];
  let start = 0;
  let at = 0;
  while (at < text.length) {
    const lineEnd = text.indexOf("\n", at);
    const end = lineEnd < 0 ? text.length : lineEnd;
    if (end - start > ANNEX_WINDOW && at > start) {
      out.push({ offset: start, text: text.slice(start, at - 1) });
      start = at;
    }
    at = end + 1;
  }
  if (start < text.length) out.push({ offset: start, text: text.slice(start) });
  return out;
};

/** Every point, passage and annex window of the act, in document order: the documents a merged search ranks beside the articles. */
export const searchableParts = (doc: LegalDocument): readonly SearchablePart[] => [
  ...doc.points.map(
    (point): SearchablePart => ({
      place: { kind: point.kind, position: point.ordinal + 1, number: point.number, label: point.label, path: point.path },
      heading: "",
      text: point.text,
      notes: point.notes.join("\n"),
    }),
  ),
  ...doc.annexes.flatMap((annex, index) =>
    windowsOf(annex.text).map(
      (window, nth): SearchablePart => ({
        place: { kind: "annex", annex: index + 1, offset: window.offset, label: annex.label, name: annex.name, path: annex.path },
        // The annex's name counts as a heading in its first window only, so one annex does not fill the hits with every window.
        heading: nth === 0 ? annex.name : "",
        text: window.text,
        notes: nth === 0 ? annex.notes.join("\n") : "",
      }),
    ),
  ),
];

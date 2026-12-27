import { drift, fail } from "./errors.js";
import type { Annex, Article, Division, DivisionKind, Form, LegalDocument, Point, Version } from "./types.js";

/**
 * An act put back together from the pieces a copy of it keeps: its units (the numbered articles, points and annexes,
 * each with a history of its own) in the order one consolidation has them, and the passages that are no unit (text
 * outside any point, an annex without a label), each with its place among the act's points or annexes. The result is
 * the document the portal parser (page.ts) gives for the same page, so everything that reads one reads the other.
 *
 * Nothing here fills a hole in silence: a piece that is missing or has no place is a failure.
 */

type Placed = { readonly text: string; readonly notes: readonly string[]; readonly path: readonly string[] };
export type HeldUnit =
  | (Placed & { readonly kind: "article"; readonly number: string; readonly label: string; readonly heading: string })
  | (Placed & { readonly kind: "point"; readonly number: string; readonly label: string })
  | (Placed & { readonly kind: "annex"; readonly label: string; readonly name: string });

/** A part of the act that is not a unit: its index among all the points and texts, or all the annexes, of the document. */
export type Passage = Placed & {
  readonly list: "points" | "annexes";
  readonly position: number;
  readonly kind: string;
  readonly number: string;
  readonly label: string;
  readonly name: string;
};

export type HeldForm = {
  readonly docId: number;
  readonly title: string;
  readonly form: Form;
  readonly versions: readonly Version[];
  readonly preamble: string;
  /** The act's divisions, when they are known; else they are drawn from the units' places (outlineFrom). */
  readonly divisions: readonly Division[] | undefined;
  readonly units: readonly HeldUnit[];
  readonly passages: readonly Passage[];
};

const broken = (title: string, what: string): never => fail(drift(`the copy of "${title}" cannot be put together: ${what}`));

/** The units of one list with its passages set in at their positions. */
const merged = <T>(title: string, list: Passage["list"], units: readonly T[], passages: readonly Passage[], of: (passage: Passage) => T): readonly T[] => {
  const own = passages.filter((passage) => passage.list === list);
  if (own.length === 0) return units;
  const total = units.length + own.length;
  const at = new Map(own.map((passage) => [passage.position, passage]));
  if (at.size !== own.length || own.some((passage) => !Number.isInteger(passage.position) || passage.position < 0 || passage.position >= total)) {
    broken(title, `its passages among the ${list} have no place of their own`);
  }
  const rest = units[Symbol.iterator]();
  return Array.from({ length: total }, (_, position): T => {
    const passage = at.get(position);
    if (passage !== undefined) return of(passage);
    const next = rest.next();
    return next.done === true ? broken(title, `its ${list} end before their last passage`) : next.value;
  });
};

/** One consolidation of an act as the document the portal parser gives for its page. */
export const heldDocument = ({ docId, title, form, versions, preamble, divisions, units, passages }: HeldForm): LegalDocument => {
  const articles: Article[] = [];
  const pointUnits: Omit<Point, "ordinal">[] = [];
  const annexUnits: Annex[] = [];
  for (const unit of units) {
    const { text, notes, path } = unit;
    if (unit.kind === "article") articles.push({ number: unit.number, label: unit.label, heading: unit.heading, text, notes, path, ordinal: articles.length });
    else if (unit.kind === "point") pointUnits.push({ kind: "point", number: unit.number, label: unit.label, text, notes, path });
    else annexUnits.push({ label: unit.label, name: unit.name, text, notes, path });
  }
  const points = merged<Omit<Point, "ordinal">>(title, "points", pointUnits, passages, (p) => ({ kind: p.kind === "point" ? "point" : "text", number: p.number, label: p.label, text: p.text, notes: p.notes, path: p.path })).map(
    (point, ordinal): Point => ({ ...point, ordinal }),
  );
  const annexes = merged<Annex>(title, "annexes", annexUnits, passages, (p) => ({ label: p.label, name: p.name, text: p.text, notes: p.notes, path: p.path }));
  return { docId, title, form, versions, preamble, outline: divisions ?? outlineFrom(articles, points, annexes), articles, points, annexes };
};

const KIND_OF: readonly (readonly [RegExp, DivisionKind])[] = [
  [/^partea\b/i, "part"],
  [/^cartea\b/i, "book"],
  [/^titlul\b/i, "title"],
  [/^capitolul\b/i, "chapter"],
  [/^subsec/i, "subsection"],
  [/^sec[tț]iunea\b/i, "section"],
];

type Node = { readonly label: string; readonly annex: Annex | undefined; first: string | undefined; last: string | undefined; readonly children: Node[] };

const nodeOf = (label: string, annex?: Annex): Node => ({ label, annex, first: undefined, last: undefined, children: [] });

/**
 * The divisions an act has, read from where its articles, points and annexes say they stand: labels and article
 * ranges, no names. A division that holds nothing is not in it. Articles come first, in order: a label met again
 * after another one is another division (each title has its "Capitolul I"). Points and annexes then join the division
 * of their path when an article already opened it.
 */
export const outlineFrom = (articles: readonly Article[], points: readonly Point[], annexes: readonly Annex[]): readonly Division[] => {
  const root = nodeOf("");
  for (const article of articles) {
    let node = root;
    for (const label of article.path) {
      const last = node.children.at(-1);
      const next = last !== undefined && last.label === label ? last : nodeOf(label);
      if (next !== last) node.children.push(next);
      next.first ??= article.number;
      next.last = article.number;
      node = next;
    }
  }
  const place = (path: readonly string[]): Node => {
    let node = root;
    for (const label of path) {
      const found = node.children.findLast((child) => child.annex === undefined && child.label === label);
      const next = found ?? nodeOf(label);
      if (found === undefined) node.children.push(next);
      node = next;
    }
    return node;
  };
  for (const point of points) place(point.path);
  for (const annex of annexes) place(annex.path).children.push(nodeOf(annex.label, annex));
  const flat = (node: Node, depth: number): readonly Division[] =>
    node.children.flatMap((child) => [
      {
        kind: child.annex !== undefined ? ("annex" as const) : (KIND_OF.find(([pattern]) => pattern.test(child.label))?.[1] ?? "subsection"),
        label: child.label,
        name: child.annex?.name ?? "",
        depth,
        firstArticle: child.first,
        lastArticle: child.last,
      },
      ...flat(child, depth + 1),
    ]);
  return flat(root, 0);
};

/** Each division with the labels of the ones around it and its own, joined: its place by label. */
const chains = (outline: readonly Division[]): readonly string[] => {
  const stack: string[] = [];
  return outline.map((division) => {
    stack.length = division.depth;
    stack.push(division.label);
    return stack.join("\u0000");
  });
};

/**
 * An outline without names, given the names (and kinds) another form of the act has for the divisions of the same
 * place: the labels from the outermost in. A place the other form has twice names neither.
 */
export const namedAs = (outline: readonly Division[], other: readonly Division[]): readonly Division[] => {
  const known = new Map<string, Division | undefined>();
  chains(other).forEach((chain, index) => known.set(chain, known.has(chain) ? undefined : other[index]));
  const places = chains(outline);
  return outline.map((division, index) => {
    const same = division.kind === "annex" ? undefined : known.get(places[index] ?? "");
    return same === undefined ? division : { ...division, kind: same.kind, name: same.name };
  });
};

/**
 * What keeps an act's divisions and its parts from being one act: a part that stands in a division the outline does
 * not have, a division that names an article the act does not have, a number of annexes that differs. Empty when they agree.
 */
export const disagreements = (doc: LegalDocument): readonly string[] => {
  const places = new Set(chains(doc.outline));
  const numbers = new Set(doc.articles.map((article) => article.number));
  const homeless = [...doc.articles.map((a) => ({ what: a.label, path: a.path })), ...doc.points.map((p) => ({ what: `point ${p.number || `#${p.ordinal + 1}`}`, path: p.path })), ...doc.annexes.map((a) => ({ what: a.label, path: a.path }))].filter(
    ({ path }) => path.length > 0 && !places.has(path.join("\u0000")),
  );
  const strays = doc.outline.filter((d) => [d.firstArticle, d.lastArticle].some((n) => n !== undefined && !numbers.has(n)));
  const annexes = doc.outline.filter((d) => d.kind === "annex").length;
  return [
    ...homeless.slice(0, 3).map(({ what, path }) => `${what} stands in ${path.join(" > ")}, which the act's divisions do not have`),
    ...strays.slice(0, 3).map((d) => `${d.label} runs from article ${d.firstArticle} to ${d.lastArticle}, which the act does not have`),
    ...(annexes === doc.annexes.length ? [] : [`its divisions name ${annexes} annexes and it has ${doc.annexes.length}`]),
  ];
};

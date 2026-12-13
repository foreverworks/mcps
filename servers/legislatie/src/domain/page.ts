import type { ChildNode, Element } from "domhandler";
import { isTag } from "domhandler";
import { parseDocument as parseHtml } from "htmlparser2";

import { articleNumber } from "./articles.js";
import { linesOf, renderLines, takeHeading } from "./body.js";
import { childWithClass, classesOf, collapse, findElement, findElements, hasClass, isPlaceholder, textOf } from "./dom.js";
import { drift, fail } from "./errors.js";
import { isPoint, pointLabelOf, type PointDraft, pointsOf } from "./points.js";
import type { Annex, Article, Division, DivisionKind, LegalDocument, Point, Version } from "./types.js";

/**
 * A portal document page (DetaliiDocument/<docId>) read into the act's outline and articles.
 *
 * What the page looks like (surveyed 2026-12-11 on the Fiscal, Civil, Penal, Labour, Civil and Criminal
 * Procedure and Fiscal Procedure codes, a decree and an older consolidation):
 *
 * - The act is a run of <span class="S_..."> elements after <span class="S_DEN"> (the act's heading, followed by
 *   S_HDR or a plain S_PAR with what the act is about, a S_EMT table and an S_PUB line). The page around it (menus,
 *   a table of contents of every article) is not read.
 * - Divisions: S_PRT (Partea), S_CRT (Cartea), S_TTL (Titlul), S_CAP (Capitolul), S_SEC (Secţiunea), S_PRG (§),
 *   each with S_xxx_TTL (its label), S_xxx_DEN (its name) and S_xxx_BDY. The name is sometimes missing from the DEN
 *   and written as the first paragraph of the body. S_PRE is a table of contents the Penal Code carries inside a
 *   Part; a Part that holds only that is left out.
 * - Articles: S_ART with S_ART_TTL ("Articolul 6^1", "Articolul 1.385", "Articolul UNIC", "Articolul I"), an always
 *   empty S_ART_DEN (the heading is the first paragraph of the body: body.ts) and S_ART_BDY. A label whose number
 *   cannot be read does not fail the act: its label and text stay with the article before it (after it, for the
 *   first). A page where no label can be read is drift.
 * - Inside: S_ALN, S_LIT, S_PCT, S_LIN (marker in _TTL, text in _BDY), S_PAR, S_BLC (a table), S_LGI (a reference,
 *   inline), S_NTA (a note), S_CIT (a quotation), S_SMN (signatures). Inserted numbers are written "6^1" in the text.
 * - Annexes: S_ANX, which holds paragraphs, tables and even divisions of its own: all of it is the annex's text.
 * - Points and paragraphs outside any article (the Normele metodologice, a court's decision): points.ts.
 *
 * The version list is a run of <a title="Consolidarea din DD.MM.YYYY" href=".../DetaliiDocument/<id>">; the one
 * shown has no href. A page with none is the act as published.
 *
 * Measured on 2026-12-11 on an 8-core x64 box with Node 26 (compiled code): the 7.2 MB Fiscal Code page (645 articles)
 * parses in about 0.35 s the first time and 0.3 s once warm, the 5.9 MB Civil Code page (2,674 articles) in about
 * 0.3 s; the process peaks near 220 MB resident while one of them is parsed (about 50 MB of that is Node itself).
 * htmlparser2 takes most of the time.
 */

const KIND_BY_CLASS: Readonly<Record<string, DivisionKind>> = {
  S_PRT: "part",
  S_CRT: "book",
  S_TTL: "title",
  S_CAP: "chapter",
  S_SEC: "section",
  S_PRG: "subsection",
};

/** Kinds from the first word of a label, for a division class this reader does not know. */
const KIND_BY_LABEL: readonly (readonly [RegExp, DivisionKind])[] = [
  [/^partea\b/i, "part"],
  [/^cartea\b/i, "book"],
  [/^titlul\b/i, "title"],
  [/^capitolul\b/i, "chapter"],
  [/^sec[tţț]iunea\b/i, "section"],
  [/^subsec[tţț]iunea\b/i, "subsection"],
  [/^(?:paragraful\b|§)/i, "subsection"],
];

/** The class of an element that has a title and a body of its own (S_TTL, S_PCT ...), apart from articles and annexes. */
const titledClassOf = (element: Element): string | undefined =>
  classesOf(element).find((name) => /^S_[A-Z]{3}$/.test(name) && name !== "S_ART" && name !== "S_ANX" && childWithClass(element, `${name}_TTL`) !== undefined && childWithClass(element, `${name}_BDY`) !== undefined);

const holdsArticles = (element: Element): boolean => findElement(element.children, (inner) => hasClass(inner, "S_ART")) !== undefined;

/** A heading over points: "A.", "IV.", or a division's word ("Capitolul ..."), never an item's marker ("a)", "(2)"). */
const GROUP_LABEL = /^(?:[A-Z]|[IVXLCDM]+)\.$/;

/** True when numbered points (points.ts) stand directly in the element's body: the budget norms' "A." over "2.1.", "2.2.". */
const holdsPoints = (element: Element, name: string, label: string): boolean =>
  pointLabelOf(element) === undefined &&
  (GROUP_LABEL.test(label) || KIND_BY_LABEL.some(([pattern]) => pattern.test(label))) &&
  (childWithClass(element, `${name}_BDY`)?.children ?? []).some((child) => isTag(child) && pointLabelOf(child) !== undefined);

/**
 * The kind of division a titled element is. The classes in KIND_BY_CLASS always are one. Any other titled
 * element (the Civil Code's "I. Efecte cu privire la regimul matrimonial" is an S_PCT) is one when articles
 * sit under it, or points under a heading such as "A.", of the kind its label says, a subsection when it says nothing.
 */
const kindOfDivision = (name: string, label: string, element: Element): DivisionKind | undefined => {
  const known = KIND_BY_CLASS[name];
  if (known !== undefined) return known;
  if (!holdsArticles(element) && !holdsPoints(element, name, label)) return undefined;
  return KIND_BY_LABEL.find(([pattern]) => pattern.test(label))?.[1] ?? "subsection";
};

/** Nodes the walk over the act's content passes by: the heading block, the contents tables and what follows the last article. */
const SKIPPED = new Set(["S_DEN", "S_HDR", "S_EMT", "S_PUB", "S_NTA", "S_PRE", "S_SMN"]);

type Builder = { readonly kind: DivisionKind; readonly label: string; readonly name: string; readonly depth: number; first: string | undefined; last: string | undefined };

/** An article of the page whose label gives no number: its text starts with that label. */
type Unnumbered = { readonly label: string; readonly text: string; readonly notes: readonly string[] };

const withUnnumbered = (article: Article, before: readonly Unnumbered[], after: readonly Unnumbered[]): Article => ({
  ...article,
  text: [...before.map((odd) => odd.text), article.text, ...after.map((odd) => odd.text)].filter((text) => text !== "").join("\n"),
  notes: [...before.flatMap((odd) => odd.notes), ...article.notes, ...after.flatMap((odd) => odd.notes)],
});

const versionLinkPattern = /^Consolidarea din (\d{2})\.(\d{2})\.(\d{4})$/;

const versionsOf = (nodes: readonly ChildNode[], docId: number): { readonly versions: readonly Version[]; readonly shown: string | undefined } => {
  const found = new Map<string, Version>();
  let shown: string | undefined;
  for (const link of findElements(nodes, (element) => element.name === "a" && versionLinkPattern.test(element.attribs["title"] ?? ""))) {
    const [, day, month, year] = versionLinkPattern.exec(link.attribs["title"] ?? "") ?? [];
    const consolidatedOn = `${year}-${month}-${day}`;
    const href = link.attribs["href"];
    const id = href === undefined ? docId : Number(/(\d+)(?:[#?].*)?$/.exec(href)?.[1]);
    if (!Number.isSafeInteger(id)) fail(drift(`a consolidation link of the page (${consolidatedOn}) does not name a document: "${href ?? ""}"`));
    if (href === undefined) shown ??= consolidatedOn;
    found.set(`${id}/${consolidatedOn}`, { docId: id, consolidatedOn });
  }
  const versions = [...found.values()].sort((a, b) => (a.consolidatedOn < b.consolidatedOn ? 1 : a.consolidatedOn > b.consolidatedOn ? -1 : 0));
  return { versions, shown };
};

/** The act's title: its heading and what S_HDR (or the plain paragraph before the issuer table) adds to it. */
const titleOf = (heading: Element): { readonly title: string; readonly following: readonly ChildNode[] } => {
  const siblings = heading.parent === null ? [] : heading.parent.children;
  const after = siblings.slice(siblings.indexOf(heading) + 1);
  const parts = [textOf(heading)];
  let used = 0;
  for (const node of after) {
    if (!isTag(node)) {
      used++;
      continue;
    }
    if (hasClass(node, "S_HDR")) parts.push(textOf(node));
    else if (hasClass(node, "S_PAR") && followedByIssuer(after, node)) parts.push(textOf(node));
    else break;
    used++;
  }
  return { title: collapse(parts.filter((part) => part !== "").join(" ")), following: after.slice(used) };
};

const followedByIssuer = (siblings: readonly ChildNode[], node: Element): boolean => {
  for (const next of siblings.slice(siblings.indexOf(node) + 1)) {
    if (!isTag(next)) continue;
    if (hasClass(next, "S_PAR") || hasClass(next, "S_HDR")) continue;
    return hasClass(next, "S_EMT") || hasClass(next, "S_PUB");
  }
  return false;
};

/** The text a titled element writes before its first block: the name of a division that is marked up as a point. */
const textBeforeFirstBlock = (children: readonly ChildNode[]): string => {
  const first = children.findIndex((child) => isTag(child) && !isPlaceholder(child) && classesOf(child).some((name) => /^S_[A-Z]{3}$/.test(name) && name !== "S_LGI"));
  return collapse((first < 0 ? children : children.slice(0, first)).map((child) => (isTag(child) && isPlaceholder(child) ? "" : textOf(child))).join(" "));
};

/** An element of the page that holds nothing of the act but a table of contents. */
const onlyContents = (children: readonly ChildNode[]): boolean => {
  const meaningful = children.filter((child) => isTag(child) && !hasClass(child, "S_NTA") && !(child.name === "br"));
  return meaningful.length > 0 && meaningful.every((child) => isTag(child) && hasClass(child, "S_PRE"));
};

/** A portal document page (DetaliiDocument/<docId>) parsed; fails with a drift error when the page is not one. */
export const parseDocument = (html: string, docId: number): LegalDocument => {
  const dom = parseHtml(html, { recognizeSelfClosing: true });
  const heading = findElement(dom.children, (element) => hasClass(element, "S_DEN"));
  if (heading === undefined) return fail(drift("the page has no act heading (S_DEN): it is not a Portal Legislativ document page, or its markup changed"));
  const { title, following } = titleOf(heading);
  if (title === "") fail(drift("the act's heading (S_DEN) on the page is empty"));

  const { versions, shown } = versionsOf(dom.children, docId);

  const builders: Builder[] = [];
  const articles: Article[] = [];
  const annexes: Annex[] = [];
  const preamble: string[] = [];
  const points: PointDraft[] = [];
  // Articles whose number cannot be read, met before the first one that can: they join it.
  let unnumbered: Unnumbered[] = [];

  const walk = (nodes: readonly ChildNode[], open: readonly Builder[]): void => {
    // Blocks outside articles, divisions and annexes, read into points when something else interrupts them.
    let loose: Element[] = [];
    const flush = (): void => {
      if (loose.length > 0) points.push(...pointsOf(loose, open.map((builder) => builder.label)));
      loose = [];
    };
    for (const node of nodes) {
      if (!isTag(node)) continue;
      const classes = classesOf(node);
      if (classes.some((name) => SKIPPED.has(name)) || (node.name === "table" && hasClass(node, "S_EMT"))) continue;
      if (classes.includes("S_ART")) {
        flush();
        addArticle(node, open);
        continue;
      }
      if (classes.includes("S_ANX")) {
        flush();
        addAnnex(node, open);
        continue;
      }
      const divisionClass = titledClassOf(node);
      const label = divisionClass === undefined ? "" : textOf(childWithClass(node, `${divisionClass}_TTL`) ?? node);
      const kind = divisionClass === undefined ? undefined : kindOfDivision(divisionClass, label, node);
      if (divisionClass !== undefined && kind !== undefined) {
        flush();
        addDivision(node, divisionClass, kind, label, open);
        continue;
      }
      if (classes.some((name) => name.startsWith("S_") || name.startsWith("A_")) || node.name === "table") {
        // A paragraph, a note or a table of the act outside any article: the enacting formula when nothing has come yet, otherwise a point or text (points.ts).
        if (open.length === 0 && articles.length === 0 && builders.length === 0 && points.length === 0 && loose.length === 0 && !isPoint(node)) preamble.push(renderLines(linesOf([node]).lines));
        else loose.push(node);
        continue;
      }
      walk(node.children, open);
    }
    flush();
  };

  const addDivision = (node: Element, name: string, kind: DivisionKind, label: string, open: readonly Builder[]): void => {
    const body = childWithClass(node, `${name}_BDY`);
    const children = body?.children ?? [];
    if (onlyContents(children)) return;
    const den = childWithClass(node, `${name}_DEN`);
    let named = den === undefined ? "" : textOf(den);
    let rest: readonly ChildNode[] = children;
    if (named === "" && !(name in KIND_BY_CLASS)) named = textBeforeFirstBlock(children);
    if (named === "") {
      const found = takeHeading(children, false);
      if (found !== undefined) {
        named = found.heading;
        rest = found.rest;
      }
    }
    const builder: Builder = { kind, label, name: named, depth: open.length, first: undefined, last: undefined };
    builders.push(builder);
    walk(rest, [...open, builder]);
  };

  const addAnnex = (node: Element, open: readonly Builder[]): void => {
    const label = textOf(childWithClass(node, "S_ANX_TTL") ?? node);
    const children = childWithClass(node, "S_ANX_BDY")?.children ?? [];
    const den = childWithClass(node, "S_ANX_DEN");
    let name = den === undefined ? "" : textOf(den);
    let rest: readonly ChildNode[] = children;
    if (name === "") {
      const found = takeHeading(children, true);
      if (found !== undefined) {
        name = found.heading;
        rest = found.rest;
      }
    }
    builders.push({ kind: "annex", label, name, depth: open.length, first: undefined, last: undefined });
    const body = linesOf(rest);
    annexes.push({ label, name, text: renderLines(body.lines), notes: body.notes, path: open.map((builder) => builder.label) });
  };

  const addArticle = (node: Element, open: readonly Builder[]): void => {
    const label = textOf(childWithClass(node, "S_ART_TTL") ?? node);
    const number = articleNumber(label);
    const den = childWithClass(node, "S_ART_DEN");
    const body = childWithClass(node, "S_ART_BDY");
    const children = body?.children ?? [];
    if (number === undefined) {
      const { lines, notes } = linesOf(children);
      const odd = { label, text: renderLines([label, den === undefined ? "" : textOf(den)].filter((line) => line !== "").map((text) => ({ level: 0, text })).concat(lines)), notes };
      const before = articles.pop();
      if (before === undefined) unnumbered.push(odd);
      else articles.push(withUnnumbered(before, [], [odd]));
      return;
    }
    const found = den !== undefined && textOf(den) !== "" ? { heading: textOf(den), notes: [] as string[], rest: children } : takeHeading(children, true);
    const { lines, notes } = linesOf(found?.rest ?? children);
    for (const builder of open) {
      builder.first ??= number;
      builder.last = number;
    }
    const article: Article = {
      number,
      label,
      heading: found?.heading ?? "",
      text: renderLines(lines),
      notes: [...(found?.notes ?? []), ...notes],
      path: open.map((builder) => builder.label),
      ordinal: articles.length,
    };
    articles.push(withUnnumbered(article, unnumbered, []));
    unnumbered = [];
  };

  walk(following, []);
  // Not one label could be read: the portal writes its articles differently now.
  const [unread] = unnumbered;
  if (unread !== undefined) fail(drift(`an article of the page is labelled "${unread.label}", which is not an article number, and no other article has one`));

  const outline: Division[] = builders.map((builder) => ({
    kind: builder.kind,
    label: builder.label,
    name: builder.name,
    depth: builder.depth,
    firstArticle: builder.first,
    lastArticle: builder.last,
  }));

  return {
    docId,
    title,
    form: shown === undefined ? { kind: "basic" } : { kind: "consolidated", consolidatedOn: shown },
    versions,
    preamble: collapseBlank(preamble),
    outline,
    articles,
    points: numbered(points, articles.length > 0),
    annexes,
  };
};

/**
 * The points in document order with their positions. In an act written in articles, text outside them is what
 * follows the last article (the place and date of signing, the act's number) or a heading over annexes: not kept.
 */
const numbered = (drafts: readonly PointDraft[], hasArticles: boolean): readonly Point[] =>
  drafts.filter((draft) => !(hasArticles && draft.kind === "text")).map((draft, ordinal) => ({ ...draft, ordinal }));

const collapseBlank = (parts: readonly string[]): string => parts.filter((part) => part !== "").join("\n");

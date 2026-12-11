/**
 * Captures the test fixtures: portal document pages (DetaliiDocument/<id>), each trimmed to a small but
 * representative excerpt. Run by hand when the portal's markup changes, never by a test or in CI:
 *
 *   npx tsx scripts/capture-fixtures.ts [--cache <dir>] [--only <name>]
 *
 * Every page is fetched politely (one request at a time, at least two seconds apart, with a client name that
 * says who is asking) unless `<dir>/<id>.html` exists: a page fetched once is kept there when `--cache` is given,
 * so a second run, or a change of what is kept, needs no new request. The act pages are public domain.
 *
 * What a fixture keeps: the page head's version list intact (the "Consolidarea din" links), the act's heading
 * block, the enacting formula, every division that holds a chosen article or annex (with its heading and its
 * unstructured paragraphs when they are short), the chosen articles whole, the chosen annexes cut to their first
 * paragraphs. What it drops: scripts, styles, the table of contents of every article, the other articles. Each
 * fixture must stay under 200 KB; the script fails otherwise. The trimmed page is parsed with the server's own
 * parser as a last check, and what it found is printed.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ChildNode, Element } from "domhandler";
import { isTag, isText } from "domhandler";
import { DomUtils, parseDocument as parseHtml } from "htmlparser2";

import { articleNumber } from "../src/domain/articles.js";
import { classesOf, findElement, findElements, hasClass, textOf } from "../src/domain/dom.js";
import { parseDocument } from "../src/domain/page.js";
import { pointLabelOf } from "../src/domain/points.js";

const CLIENT_NAME = "mcps-legislatie/0.1 (+https://github.com/foreverworks/mcps)";
const PAUSE_MS = 2000;
const MAX_BYTES = 200 * 1024;
/** Unstructured paragraphs and notes of a division or of the page that are longer than this are dropped. */
const MAX_LOOSE_BYTES = 3 * 1024;

type Spec = {
  /** The fixture's file name, without extension. */
  readonly name: string;
  readonly docId: number;
  /** Canonical numbers of the articles to keep. Empty with `everything`: the page as it is. */
  readonly articles: readonly string[];
  /** Positions (from 0, document order) of the annexes to keep; the others are dropped. */
  readonly annexes?: readonly number[];
  /** How many paragraphs of each kept annex survive. */
  readonly annexChildren?: number;
  /** Keep every article and annex (a short act). */
  readonly everything?: boolean;
  /**
   * Points to keep in an act written in points, as "<the label of the outermost division>|<number>" ("Titlul II|13"),
   * each with the paragraphs that follow it as its own. The other points and their paragraphs are dropped.
   */
  readonly points?: readonly string[];
};

const SPECS: readonly Spec[] = [
  // The latest consolidation of the Fiscal Code: headings, items, inserted numbers, notes, an abrogated article, divisions named by a paragraph, annexes with lists and tables.
  { name: "cod-fiscal-315385", docId: 315385, articles: ["1", "2", "3", "4", "8^1", "18^2", "27", "138^1", "148"], annexes: [0, 1, 4, 5, 7, 8], annexChildren: 12 },
  // An older consolidation of the same act: the page shows another date as selected.
  { name: "cod-fiscal-314311", docId: 314311, articles: ["1", "2", "8^1"], annexes: [], annexChildren: 0 },
  // The Civil Code: books, a subsection numbered I., II., dotted thousands in article numbers, a trailing dot in a label.
  { name: "cod-civil-130143", docId: 130143, articles: ["1", "2", "385", "386", "387", "388", "788", "1000", "1385", "2029^1"], annexes: [], annexChildren: 0 },
  // The Criminal Code: a Part that holds only a table of contents, then the real Parts.
  { name: "cod-penal-109855", docId: 109855, articles: ["1", "5", "112^1", "218^1", "219^2"], annexes: [], annexChildren: 0 },
  // The Code of Criminal Procedure: paragraphs ("§ 1.") under a section.
  { name: "cod-procedura-penala-120611", docId: 120611, articles: ["1", "125", "130"], annexes: [], annexChildren: 0 },
  // The Fiscal Procedure Code: annexes that hold sections of their own.
  { name: "cod-procedura-fiscala-170007", docId: 170007, articles: ["1", "2"], annexes: [1, 3], annexChildren: 14 },
  // The Labour Code: articles without a marginal heading.
  { name: "cod-muncii-128647", docId: 128647, articles: ["1", "2", "3"], annexes: [], annexChildren: 0 },
  // The Fiscal Code by its base id: tables with merged cells (art. 77's deduction table: a header over two columns; art. 105's two lists in one table; Annex 1 of Titlul VIII (the 8th annex of the page), the excise rates: unit and number cells that span rows), and art. 157, a real heading that ends with a colon.
  { name: "cod-fiscal-171282", docId: 171282, articles: ["77", "105", "157"], annexes: [7], annexChildren: 12 },
  // The Insolvency Law: articles that open with a lead-in to a list ("...se bazează pe următoarele principii:"), not a heading; the act has no marginal headings.
  { name: "cod-insolventei-159286", docId: 159286, articles: ["4", "161", "311^1"], annexes: [], annexChildren: 0 },
  // A decree promulgating the Civil Code: never consolidated, so no version list.
  { name: "decret-109879", docId: 109879, articles: [], everything: true },
  // The Normele metodologice of the Codul fiscal: no article, numbered points under titles, chapters and sections,
  // numbered again in each title (point 1 of Titlul I and of Titlul II); a point whose paragraphs follow it as
  // siblings (Titlul I, 1), points on art. 25 (Titlul II, 13, 14, 16^1), a second paragraph as a plain S_PAR
  // (Titlul II, 19), an abrogated section (24), an annotation after a point (4^1), a heading between points
  // (Titlul VIII, before 135) and an annex with a table (Titlul VII, Anexa nr. 6).
  {
    name: "norme-cod-fiscal-174823",
    docId: 174823,
    articles: [],
    points: ["Titlul I|1", "Titlul I|4", "Titlul I|6", "Titlul II|1", "Titlul II|4^1", "Titlul II|13", "Titlul II|14", "Titlul II|16^1", "Titlul II|19", "Titlul II|24", "Titlul VIII|135", "Titlul VIII|136"],
    annexes: [5],
    annexChildren: 40,
  },
  // Norms numbered by chapter ("1.1.", "1.10."), points grouped under lettered headings ("A.", an S_LIT) and a rule
  // of dashes after the last point.
  { name: "norme-buget-305726", docId: 305726, articles: [], points: ["Capitolul I|1.1", "Capitolul I|1.2", "Capitolul I|1.10", "Capitolul II|2.1", "Capitolul II|2.4"], annexes: [], annexChildren: 0 },
];

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const fetchPage = async (id: number): Promise<string> => {
  const response = await fetch(`https://legislatie.just.ro/Public/DetaliiDocument/${id}`, { headers: { "User-Agent": CLIENT_NAME } });
  if (!response.ok) throw new Error(`DetaliiDocument/${id}: HTTP ${response.status}`);
  return await response.text();
};

const DIVISION_CLASS = /^S_(?:PRT|CRT|TTL|CAP|SEC|PRG)$/;

const outerSize = (node: ChildNode): number => DomUtils.getOuterHTML(node).length;

/** The number of the article an S_ART element holds. */
const numberOf = (article: Element): string | undefined => {
  const title = article.children.find((child): child is Element => isTag(child) && hasClass(child, "S_ART_TTL"));
  return title === undefined ? undefined : articleNumber(textOf(title));
};

/** Drops every child of `parent` for which `keep` is false, and whitespace-only text between blocks. */
const keepOnly = (parent: Element, keep: (child: ChildNode) => boolean): void => {
  for (const child of [...parent.children]) {
    if (isText(child) && child.data.trim() === "") DomUtils.removeElement(child);
    else if (!keep(child)) DomUtils.removeElement(child);
  }
};

/** Rows of a table and paragraphs of a long block kept in an annex. */
const SHORT = 10;

/** A kept annex, cut further: no table over SHORT rows, no block of paragraphs over SHORT items when it is large. */
const shorten = (annex: Element): void => {
  for (const table of findElements(annex.children, (e) => e.name === "table")) findElements(table.children, (e) => e.name === "tr").slice(SHORT).forEach((row) => DomUtils.removeElement(row));
  for (const block of annex.children.filter(isTag)) {
    if (outerSize(block) > MAX_LOOSE_BYTES) block.children.filter(isTag).slice(SHORT).forEach((extra) => DomUtils.removeElement(extra));
  }
};

const trim = (dom: ReturnType<typeof parseHtml>, spec: Spec): void => {
  for (const element of findElements(dom.children, (e) => e.name === "script" || e.name === "style" || e.name === "noscript")) DomUtils.removeElement(element);
  // The table of contents lists every article of the act, with its own copy of every number: not read by the parser, large.
  for (const contents of findElements(dom.children, (e) => e.name === "ul" && hasClass(e, "nav"))) [...contents.children].forEach((child) => DomUtils.removeElement(child));

  const heading = findElement(dom.children, (e) => hasClass(e, "S_DEN"));
  const content = heading?.parent;
  if (heading === undefined || content === null || content === undefined || !isTag(content)) throw new Error(`${spec.name}: no act heading in the page`);

  const wanted = new Set(spec.articles);
  const annexes = findElements(content.children, (e) => hasClass(e, "S_ANX"));
  const keptAnnexes = new Set(spec.everything === true ? annexes : (spec.annexes ?? []).flatMap((index) => annexes[index] ?? []));

  const wantedPoints = new Set(spec.points ?? []);
  /** Paragraphs that follow a point are its own (src/domain/points.ts). */
  const continuing = (element: Element): boolean => element.name === "table" || classesOf(element).some((name) => ["S_ALN", "S_LIT", "S_LIN", "S_PAR", "S_BLC", "S_CIT"].includes(name));

  const visit = (parent: Element, outermost: string | undefined): void => {
    // Whether the last point met in this parent is kept: undefined before the first one.
    let keepingPoint: boolean | undefined;
    keepOnly(parent, (child) => {
      if (!isTag(child)) return true;
      const classes = classesOf(child);
      const point = spec.points === undefined ? undefined : pointLabelOf(child);
      if (point !== undefined) {
        keepingPoint = wantedPoints.has(`${outermost ?? ""}|${point.number}`);
        return keepingPoint;
      }
      if (keepingPoint !== undefined && continuing(child)) return keepingPoint;
      keepingPoint = undefined;
      if (classes.includes("S_ART")) {
        const number = numberOf(child);
        return spec.everything === true || (number !== undefined && wanted.has(number));
      }
      if (classes.includes("S_ANX")) {
        if (!keptAnnexes.has(child)) return false;
        const body = child.children.find((inner): inner is Element => isTag(inner) && hasClass(inner, "S_ANX_BDY"));
        if (body !== undefined && spec.annexChildren !== undefined && spec.everything !== true) {
          body.children.filter(isTag).slice(spec.annexChildren).forEach((extra) => DomUtils.removeElement(extra));
          shorten(body);
        }
        return true;
      }
      if (classes.includes("S_PRE")) {
        // A table of contents the Criminal Code carries inside a Part: kept, shortened.
        child.children.filter(isTag).slice(SHORT).forEach((extra) => DomUtils.removeElement(extra));
        return true;
      }
      const division = classes.find((name) => DIVISION_CLASS.test(name));
      const titled = division === undefined && classes.some((name) => /^S_[A-Z]{3}$/.test(name) && child.children.some((inner) => isTag(inner) && hasClass(inner, `${name}_TTL`)));
      if (division !== undefined || titled) {
        const body = child.children.find((inner): inner is Element => isTag(inner) && classesOf(inner).some((name) => name.endsWith("_BDY")));
        if (body === undefined) return outerSize(child) <= MAX_LOOSE_BYTES;
        const title = child.children.find((inner): inner is Element => isTag(inner) && classesOf(inner).some((name) => name.endsWith("_TTL")));
        visit(body, outermost ?? (title === undefined ? undefined : textOf(title)));
        const holdsContents = findElement(body.children, (e) => hasClass(e, "S_PRE")) !== undefined;
        return holdsContents || findElement(body.children, (e) => hasClass(e, "S_ART") || hasClass(e, "S_ANX") || pointLabelOf(e) !== undefined) !== undefined;
      }
      // A paragraph, a note, the issuer table, a signature: kept when short.
      return outerSize(child) <= MAX_LOOSE_BYTES;
    });
  };
  visit(content, undefined);
};

/** The five largest elements (outermost first) of what is left, to see what to drop when a fixture is too big. */
const largest = (dom: ReturnType<typeof parseHtml>): string =>
  findElements(dom.children, () => true)
    .map((element) => ({ element, size: outerSize(element) }))
    .filter(({ element }) => element.children.filter(isTag).every((inner) => outerSize(inner) < outerSize(element) / 2))
    .sort((a, b) => b.size - a.size)
    .slice(0, 5)
    .map(({ element, size }) => `${element.name}.${classesOf(element).join(".")}#${element.attribs["id"] ?? ""} ${size}`)
    .join("; ");

const capture = async (spec: Spec, cache: string | undefined, lastRequest: { at: number }): Promise<void> => {
  const cached = cache === undefined ? undefined : join(cache, `${spec.docId}.html`);
  let html: string;
  if (cached !== undefined && existsSync(cached)) {
    html = readFileSync(cached, "utf8");
  } else {
    const wait = lastRequest.at + PAUSE_MS - Date.now();
    if (wait > 0) await pause(wait);
    html = await fetchPage(spec.docId);
    lastRequest.at = Date.now();
    if (cached !== undefined) {
      mkdirSync(dirname(cached), { recursive: true });
      writeFileSync(cached, html);
    }
  }
  const dom = parseHtml(html, { recognizeSelfClosing: true });
  trim(dom, spec);
  const out = DomUtils.getOuterHTML(dom, { encodeEntities: "utf8" });
  const bytes = Buffer.byteLength(out);
  if (bytes > MAX_BYTES) throw new Error(`${spec.name}: ${bytes} bytes, over the ${MAX_BYTES} limit: keep fewer articles or annex paragraphs. The largest parts: ${largest(dom)}`);
  const parsed = parseDocument(out, spec.docId);
  const target = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures", `${spec.name}.html`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, out);
  console.log(
    `${spec.name}: ${Math.round(bytes / 1024)} KB, ${parsed.articles.length} articles (${parsed.articles.map((a) => a.number).join(", ")}), ${parsed.points.length} points (${parsed.points.map((p) => `${p.path[0] ?? ""}|${p.number || "text"}`).join(", ")}), ${parsed.outline.length} divisions, ${parsed.annexes.length} annexes, ${parsed.versions.length} versions`,
  );
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const option = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    return at < 0 ? undefined : args[at + 1];
  };
  const cache = option("--cache");
  const only = option("--only");
  const chosen = SPECS.filter((spec) => only === undefined || spec.name === only);
  if (chosen.length === 0) throw new Error(`no fixture is named "${only ?? ""}"; the names are ${SPECS.map((spec) => spec.name).join(", ")}`);
  const lastRequest = { at: 0 };
  for (const spec of chosen) await capture(spec, cache, lastRequest);
};

await main();

/**
 * Stand-ins for the pure domain modules another slice writes (the code
 * registry, article selection, search and version choice), faithful to their
 * contract in src/domain, so this layer is tested on its own: each test file
 * that needs them mocks the module with the matching export below. With the
 * real modules in place the same tests run against them by deleting the
 * `vi.mock` lines.
 */
import { inputError, fail } from "../src/domain/errors.js";
import type { Code } from "../src/domain/acts.js";
import type { ArticleSpec, ArticleWanted, Picked, Selection, SelectionLimits } from "../src/domain/articles.js";
import type { Hit } from "../src/domain/search.js";
import type { Article, LegalDocument, Version } from "../src/domain/types.js";

export const fold = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();

export const CODES: readonly Code[] = [
  { key: "cod-fiscal", name: "Codul fiscal", act: "Legea nr. 1/2099", aliases: ["cod fiscal", "codul fiscal"], docId: 100 },
  { key: "cod-civil", name: "Codul civil", act: "Legea nr. 2/2099", aliases: ["cod civil", "codul civil"], docId: 300 },
];

export const resolveAct = (input: string): number => {
  const text = input.trim();
  const key = fold(text);
  const code = CODES.find((c) => c.key === key || c.aliases.includes(key));
  if (code !== undefined) return code.docId;
  if (/^\d+$/.test(text)) return Number(text);
  const url = /^https:\/\/legislatie\.just\.ro\/Public\/DetaliiDocument(?:Afis)?\/(\d+)/.exec(text);
  if (url?.[1] !== undefined) return Number(url[1]);
  return fail(inputError(`"${input}" is not a code, a document id or a portal link`));
};

export const articleNumber = (raw: string): string | undefined => {
  const match = /^(?:art(?:icolul|\.)?\s*)?(\d+)(?:\s*\^\s*(\d+))?$/iu.exec(raw.trim());
  return match === null ? undefined : match[2] === undefined ? match[1] : `${match[1]}^${match[2]}`;
};

export const parseArticleSpec = (spec: string): ArticleSpec => {
  const items = spec.split(",").map((part) => part.trim());
  return items.map((item): ArticleWanted => {
    const [from, to, ...rest] = item.split("-").map((p) => articleNumber(p));
    if (from === undefined || rest.length > 0 || (item.includes("-") && to === undefined)) return fail(inputError(`"${item}" is not an article number or a range`));
    return to === undefined ? { kind: "one", number: from } : { kind: "range", from, to };
  });
};

export const selectArticles = (doc: LegalDocument, spec: ArticleSpec, limits: SelectionLimits): Selection => {
  const index = (number: string): number => doc.articles.findIndex((a) => a.number === number);
  const wanted = new Set<number>();
  const missing: string[] = [];
  for (const item of spec) {
    if (item.kind === "one") {
      const i = index(item.number);
      if (i < 0) missing.push(item.number);
      else wanted.add(i);
    } else {
      const [from, to] = [index(item.from), index(item.to)];
      if (from < 0) missing.push(item.from);
      else if (to < 0) missing.push(item.to);
      else for (let i = Math.min(from, to); i <= Math.max(from, to); i++) wanted.add(i);
    }
  }
  const ordered = [...wanted].sort((a, b) => a - b);
  const picked: Picked[] = [];
  let chars = 0;
  let truncated = false;
  for (const i of ordered) {
    const article = doc.articles[i] as Article;
    if (picked.length >= limits.maxArticles) {
      truncated = true;
      break;
    }
    if (chars + article.text.length > limits.maxChars) {
      truncated = true;
      if (picked.length === 0) picked.push({ article: { ...article, text: article.text.slice(0, limits.maxChars) }, requested: true, cut: true });
      break;
    }
    chars += article.text.length;
    picked.push({ article, requested: true, cut: false });
  }
  if (limits.neighbours) {
    const have = new Set(picked.map((p) => p.article.ordinal));
    for (const p of [...picked]) {
      for (const n of [p.article.ordinal - 1, p.article.ordinal + 1]) {
        const article = doc.articles[n];
        if (article !== undefined && !have.has(n)) {
          have.add(n);
          picked.push({ article, requested: false, cut: false });
        }
      }
    }
    picked.sort((a, b) => a.article.ordinal - b.article.ordinal);
  }
  return { picked, missing, truncated };
};

export const searchDocument = (doc: LegalDocument, query: string, limit: number): readonly Hit[] => {
  const words = fold(query).split(" ");
  return doc.articles
    .filter((a) => words.every((w) => fold(`${a.heading} ${a.text}`).includes(w)))
    .slice(0, limit)
    .map((a, i) => ({ number: a.number, label: a.label, heading: a.heading, path: a.path, excerpt: a.text.slice(0, 60), score: 10 - i }));
};

export const versionOn = (versions: readonly Version[], date: string): Version | undefined =>
  [...versions].filter((v) => v.consolidatedOn <= date).sort((a, b) => (a.consolidatedOn < b.consolidatedOn ? 1 : -1))[0];

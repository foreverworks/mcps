import { readFileSync } from "node:fs";

import { asAppError, type AppError } from "../src/domain/errors.js";
import { parseDocument } from "../src/domain/page.js";
import type { Article, LegalDocument } from "../src/domain/types.js";

/** A captured portal page (scripts/capture-fixtures.ts), as text. */
export const fixtureHtml = (name: string): string => readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), "utf8");

/** The fixture parsed as the document it was captured from. */
export const parsedFixture = (name: string, docId: number): LegalDocument => parseDocument(fixtureHtml(name), docId);

/** The tagged failure `fn` throws; fails the test when it throws nothing. */
export const failureOf = (fn: () => unknown): AppError => {
  try {
    fn();
  } catch (thrown) {
    const error = asAppError(thrown);
    if (error === undefined) throw thrown;
    return error;
  }
  throw new Error("expected a tagged failure, but nothing was thrown");
};

export const articleOf = (doc: LegalDocument, number: string): Article => {
  const found = doc.articles.find((article) => article.number === number);
  if (found === undefined) throw new Error(`the document has no article ${number}`);
  return found;
};

/** A document made of the given articles, for the rules that do not depend on a page. */
export const documentOf = (articles: readonly { readonly number: string; readonly heading?: string; readonly text?: string; readonly notes?: readonly string[]; readonly path?: readonly string[] }[]): LegalDocument => ({
  docId: 1,
  title: "ACT",
  form: { kind: "basic" },
  versions: [],
  preamble: "",
  outline: [],
  articles: articles.map((article, ordinal) => ({
    number: article.number,
    label: `Articolul ${article.number}`,
    heading: article.heading ?? "",
    text: article.text ?? "",
    notes: article.notes ?? [],
    path: article.path ?? [],
    ordinal,
  })),
  points: [],
  annexes: [],
});

/** A page of the portal's markup around an act's blocks, enough for the parser. */
export const pageOf = (blocks: string, head = "ACT din 2020"): string =>
  `<html><body><div id="forme_act_container"><div class="content_forma_act" data-state="loaded"><span class="S_DEN">${head}</span>${blocks}</div></div></body></html>`;

export const articleBlock = (label: string, body: string, den = ""): string =>
  `<span class="S_ART"><span class="TAG_COLLAPSED"> + </span><span class="S_ART_TTL">${label}</span><span class="S_ART_DEN">${den}</span><span class="S_ART_BDY">${body}</span></span>`;

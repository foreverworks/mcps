import { compact } from "@foreverworks/mcp-kit";

import { parseArticleSpec, selectArticles } from "../../domain/articles.js";
import { fail, notFound } from "../../domain/errors.js";
import { remainingSpec } from "../../domain/outline.js";
import { holdings } from "../../domain/parts.js";
import type { Documents } from "../documents.js";
import { actFields, type ActRequest, readAct } from "./common.js";

/** What one call can carry. */
export const MAX_ARTICLES = 25;
export const MAX_CHARS = 60_000;

export type ReadArticlesArgs = ActRequest & { readonly articles: string; readonly neighbours: boolean; readonly notes: boolean };

/** The articles asked for, as plain text with their path through the act, within the call's limits. */
export const readArticles = async (documents: Documents, args: ReadArticlesArgs) => {
  const spec = parseArticleSpec(args.articles);
  const r = await readAct(documents, args);
  const { doc } = r;
  const selection = selectArticles(doc, spec, { neighbours: args.neighbours, maxArticles: MAX_ARTICLES, maxChars: MAX_CHARS, notes: args.notes });
  if (!selection.picked.some((p) => p.requested)) {
    const first = doc.articles[0]?.number;
    const last = doc.articles[doc.articles.length - 1]?.number;
    return fail(
      notFound(
        first === undefined
          ? `"${doc.title}" has no numbered articles. ${holdings(doc) || "act_outline shows what it holds."}`
          : `"${doc.title}" has no article ${selection.missing.join(", ")}: its articles run from ${first} to ${last}`,
      ),
    );
  }
  const cut = selection.picked.some((p) => p.cut);
  let next: string | undefined;
  if (selection.truncated) {
    const wanted = selectArticles(doc, spec, { neighbours: false, maxArticles: Number.MAX_SAFE_INTEGER, maxChars: Number.MAX_SAFE_INTEGER, notes: args.notes }).picked.filter((p) => p.requested);
    // A cut article counts as done: asking for it again would cut it at the same place. Its rest comes from export_act.
    const done = new Set(selection.picked.filter((p) => p.requested).map((p) => p.article.number));
    next = remainingSpec(
      wanted.map((p) => p.article),
      done,
      20,
    );
  }
  const notes = [
    selection.truncated ? `A call carries at most ${MAX_ARTICLES} articles and ${MAX_CHARS} characters of article text${args.notes ? " and notes" : ""}, and that stopped the answer before every article asked for.${next === undefined ? "" : ` Ask next for "${next}".`}` : undefined,
    cut ? "An article marked cut is longer than one call carries and stops at the character limit (its notes too, when they were asked for): export_act reads it whole, in pieces." : undefined,
    selection.missing.length > 0 ? `The act has no article ${selection.missing.join(", ")}.` : undefined,
  ];
  return compact({
    ...actFields(r, ...notes),
    count: selection.picked.length,
    articles: selection.picked.map((p) =>
      compact({
        number: p.article.number,
        label: p.article.label,
        heading: p.article.heading,
        path: [...p.article.path],
        text: p.article.text,
        notes: args.notes ? [...p.article.notes] : undefined,
        requested: p.requested,
        cut: p.cut,
      }),
    ),
    missing: [...selection.missing],
    truncated: selection.truncated,
    next_articles: next,
  });
};

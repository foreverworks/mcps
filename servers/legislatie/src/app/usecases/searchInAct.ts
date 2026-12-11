import { fail, inputError } from "../../domain/errors.js";
import { searchDocument } from "../../domain/search.js";
import type { Documents } from "../documents.js";
import { actFields, type ActRequest, readAct } from "./common.js";

export const DEFAULT_HITS = 10;
export const MAX_HITS = 25;

export type SearchInActArgs = ActRequest & { readonly query: string; readonly limit: number };

/** The articles of one act that hold every word of a query, best first, each with an excerpt. */
export const searchInAct = async (documents: Documents, args: SearchInActArgs) => {
  const query = args.query.trim();
  if (query === "") return fail(inputError("query holds no words"));
  const r = await readAct(documents, args);
  const hits = searchDocument(r.doc, query, args.limit);
  return {
    ...actFields(r, hits.length === 0 ? "No article holds every word of the query: try fewer or shorter words." : undefined),
    query,
    count: hits.length,
    hits: hits.map((h) => ({ number: h.number, label: h.label, heading: h.heading, path: [...h.path], excerpt: h.excerpt, score: h.score })),
  };
};

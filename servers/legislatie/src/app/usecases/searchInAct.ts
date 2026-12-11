import { fail, inputError } from "../../domain/errors.js";
import { type Hit, searchDocument } from "../../domain/search.js";
import type { Documents } from "../documents.js";
import { actFields, type ActRequest, readAct } from "./common.js";

export const DEFAULT_HITS = 10;
export const MAX_HITS = 25;

export type SearchInActArgs = ActRequest & { readonly query: string; readonly limit: number };

/** A hit as the tool answers it: flat, with the fields the reader of its kind takes. */
const hitFields = ({ place, excerpt, score }: Hit) => {
  const common = { kind: place.kind, label: place.label, path: [...place.path], excerpt, score };
  switch (place.kind) {
    case "article":
      return { ...common, number: place.number, heading: place.heading };
    case "point":
    case "text":
      return { ...common, position: place.position, ...(place.number === "" ? {} : { number: place.number }) };
    case "annex":
      return { ...common, annex: place.annex, offset: place.offset, ...(place.name === "" ? {} : { name: place.name }) };
  }
};

/** The articles, points, passages and annexes of one act that hold every word of a query, best first, each with an excerpt; when none does, the ones that hold most of them, marked `partial`. */
export const searchInAct = async (documents: Documents, args: SearchInActArgs) => {
  const query = args.query.trim();
  if (query === "") return fail(inputError("query holds no words"));
  const r = await readAct(documents, args);
  const { hits, partial } = searchDocument(r.doc, query, args.limit);
  const note = partial
    ? "No part of the act holds every word of the query: these hold most of them, best first. Try fewer words for an exact match."
    : hits.length === 0
      ? "No part of the act holds every word of the query: try fewer or shorter words."
      : undefined;
  return {
    ...actFields(r, note),
    query,
    partial,
    count: hits.length,
    hits: hits.map(hitFields),
  };
};

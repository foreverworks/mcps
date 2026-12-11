import { compact } from "@foreverworks/mcp-kit";

import { fail, inputError } from "../../domain/errors.js";
import { fold } from "../../domain/search.js";
import type { Deps, SearchQuery } from "../ports.js";

/** How many acts the portal answers a page. */
export const PAGE_SIZE = 10;

export type SearchActsArgs = {
  readonly title: string | undefined;
  readonly text: string | undefined;
  readonly number: string | undefined;
  readonly year: number | undefined;
  readonly type: string | undefined;
  readonly page: number;
};

const blankToUndefined = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

/** Acts found by the portal's own search, a page at a time, optionally narrowed to one type. */
export const searchActs = async (deps: Deps, args: SearchActsArgs) => {
  const query: SearchQuery = compact({ title: blankToUndefined(args.title), text: blankToUndefined(args.text), number: blankToUndefined(args.number), year: args.year, page: args.page });
  if (query.title === undefined && query.text === undefined && query.number === undefined && query.year === undefined) {
    return fail(inputError("give at least one of title, text, number or year: the portal does not list acts without a question"));
  }
  const found = await deps.portal.search(query);
  // The portal's SearchAn is a lower bound ("from this year on"), not the year: the year is made exact here, on the year each act's title is dated.
  const inYear = args.year === undefined ? found : found.filter((act) => act.year === undefined || act.year === args.year);
  const dropped = found.length - inYear.length;
  const undated = args.year === undefined ? 0 : inYear.filter((act) => act.year === undefined).length;
  const wanted = blankToUndefined(args.type);
  const kept = wanted === undefined ? inYear : inYear.filter((act) => fold(act.type).includes(fold(wanted)));
  const filtered = dropped > 0 || wanted !== undefined;
  const sentences = [
    `The portal answers at most ${PAGE_SIZE} acts a page${found.length >= PAGE_SIZE ? `: this page is full, so ask for page ${args.page + 1} to see more` : ", and this page was not full, so there are no more"}.`,
    dropped > 0
      ? `The portal takes year as a starting point, not as the year, so ${dropped} of this page's ${found.length} acts dated in other years than ${args.year} were dropped (${inYear.length} kept). It lists the oldest first: a page that reaches later years has usually passed the acts of ${args.year}, and the pages after it are likely to hold later years only.`
      : undefined,
    undated > 0 ? `${undated} act${undated === 1 ? "" : "s"} whose title carries no date could not be checked against the year and ${undated === 1 ? "was" : "were"} kept.` : undefined,
    wanted !== undefined ? `The type filter was applied to this page's acts only (${kept.length} of ${inYear.length} kept).` : undefined,
    filtered && found.length > 0 ? `So this page can hold fewer than ${PAGE_SIZE} acts and still not be the last: go by maybe_more, not by count.` : undefined,
    found.length === 0 ? (args.page === 0 ? "Nothing matched: try fewer or shorter words, or search the title and the text separately." : "There is nothing on this page: the earlier pages hold every match.") : undefined,
  ];
  return {
    ok: true as const,
    page: args.page,
    count: kept.length,
    acts: kept.map((act) =>
      compact({
        doc_id: act.docId,
        type: act.type,
        number: act.number,
        title: act.title,
        issuer: act.issuer,
        publication: act.publication,
        year: act.year,
        in_force_from: act.inForceFrom,
        url: act.url,
      }),
    ),
    maybe_more: found.length >= PAGE_SIZE,
    note: sentences.filter((s): s is string => s !== undefined).join(" "),
  };
};

import { compact } from "@foreverworks/mcp-kit";

import { holdings, parseDivisionPath, parsePointSpec, type PointQuery, selectPoints, wantedArticle } from "../../domain/parts.js";
import type { Documents } from "../documents.js";
import { actFields, type ActRequest, notFoundIn, readAct } from "./common.js";

/** What one call can carry: as read_articles, more parts since points are short. */
export const MAX_POINTS = 50;
export const MAX_POINT_CHARS = 60_000;

export type ReadPointsArgs = ActRequest & {
  readonly division: string | undefined;
  readonly points: string | undefined;
  readonly article: string | undefined;
  readonly notes: boolean;
};

/** Points and passages of an act that is not (only) articles, by division and number, range, position or the article they apply. */
export const readPoints = async (documents: Documents, args: ReadPointsArgs) => {
  const query: PointQuery = {
    division: args.division === undefined || args.division.trim() === "" ? [] : parseDivisionPath(args.division),
    spec: args.points === undefined || args.points.trim() === "" ? undefined : parsePointSpec(args.points),
    article: args.article === undefined || args.article.trim() === "" ? undefined : wantedArticle(args.article),
  };
  const r = await readAct(documents, args);
  const { doc } = r;
  if (doc.points.length === 0) {
    const written = `${doc.articles.length > 0 ? `: it is written in ${doc.articles.length} articles, which read_articles reads` : ""}${doc.annexes.length > 0 ? `, and ${doc.annexes.length} annexes (read_annex)` : ""}`;
    return notFoundIn(
      r,
      r.unrecorded.includes("passages")
        ? `"${doc.title}" has no numbered points in this copy, and any text it has outside its articles, points and annexes is not recorded in it${written}`
        : `"${doc.title}" has no points or text outside its articles${written}`,
    );
  }
  const selection = selectPoints(doc, query, { maxPoints: MAX_POINTS, maxChars: MAX_POINT_CHARS, notes: args.notes });
  if (selection.picked.length === 0) {
    const where = [
      args.division === undefined || args.division.trim() === "" ? undefined : `in ${args.division.trim()}`,
      query.article === undefined ? undefined : `applying art. ${query.article}`,
    ].filter((part): part is string => part !== undefined);
    return notFoundIn(
      r,
      `"${doc.title}" has no ${selection.missing.length > 0 ? `point ${selection.missing.join(", ")}` : "points"}${where.length > 0 ? ` ${where.join(" ")}` : ""}. ${holdings(doc)} act_outline lists the divisions and the points each holds.`,
    );
  }
  const cut = selection.picked.some((p) => p.cut);
  const notes = [
    selection.truncated
      ? `A call carries at most ${MAX_POINTS} points and ${MAX_POINT_CHARS} characters of their text and notes, and that stopped the answer before every point asked for.${selection.next === undefined ? "" : ` Ask next for points "${selection.next}" (positions in the act)${query.article === undefined ? "" : ", with the same article"}.`}`
      : undefined,
    cut ? "A point marked cut is longer than one call carries and stops at the character limit: export_act reads it whole, in pieces." : undefined,
    selection.missing.length > 0 ? `Not found: ${selection.missing.join(", ")}.` : undefined,
  ];
  return compact({
    ...actFields(r, ...notes),
    count: selection.picked.length,
    points: selection.picked.map((p) =>
      compact({
        position: p.point.ordinal + 1,
        kind: p.point.kind,
        number: p.point.kind === "point" ? p.point.number : undefined,
        label: p.point.kind === "point" ? p.point.label : undefined,
        path: [...p.point.path],
        applies_to: p.appliesTo,
        text: p.point.text,
        notes: args.notes ? [...p.point.notes] : undefined,
        cut: p.cut,
      }),
    ),
    missing: [...selection.missing],
    truncated: selection.truncated,
    next_points: selection.next,
  });
};

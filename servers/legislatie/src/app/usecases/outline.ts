import { compact } from "@foreverworks/mcp-kit";

import { cutOutline } from "../../domain/outline.js";
import { holdings, pointsByDivision } from "../../domain/parts.js";
import type { Documents } from "../documents.js";
import { actFields, type ActRequest, readAct } from "./common.js";

export const MAX_VERSIONS = 30;
export const MAX_DIVISIONS = 200;
export const MAX_ANNEXES = 50;
/** How much of the preamble the outline shows; read_annex with annex "preamble" reads all of it. */
export const PREAMBLE_SHOWN = 300;

/** An act's shape: its consolidations, its divisions with their article ranges, and its annexes. */
export const actOutline = async (documents: Documents, request: ActRequest) => {
  const r = await readAct(documents, request);
  const { doc } = r;
  const outline = cutOutline(doc.outline, MAX_DIVISIONS);
  const pointsIn = pointsByDivision(doc.outline, doc.points);
  const pointsOf = new Map(doc.outline.map((division, index) => [division, pointsIn[index]]));
  const numbered = doc.points.filter((point) => point.kind === "point");
  const cutNote =
    outline.kind === "depth"
      ? `The outline is long: it shows the divisions down to nesting depth ${outline.depth} (${outline.items.length} of ${doc.outline.length}). ${doc.articles.length > 0 ? "Read a range of articles, or search_in_act, to find what is inside them." : 'read_points with a division ("Titlul II > Capitolul II") reads what is inside one.'}`
      : outline.kind === "first"
        ? `The outline is long: it shows the first ${outline.items.length} of ${doc.outline.length} divisions.`
        : undefined;
  const versionsNote = r.versions.length > MAX_VERSIONS ? `Only the newest ${MAX_VERSIONS} of ${r.versions.length} consolidations are listed.` : undefined;
  const annexesNote = doc.annexes.length > MAX_ANNEXES ? `Only the first ${MAX_ANNEXES} of ${doc.annexes.length} annexes are listed; read_annex reads any of them by its number.` : undefined;
  const writtenNote = doc.articles.length === 0 ? holdings(doc) || undefined : doc.points.length > 0 ? `Besides its articles, ${holdings(doc).replace(/^It is written in /, "it has ")}` : undefined;
  const preambleCut = doc.preamble.length > PREAMBLE_SHOWN;
  const sortedVersions = [...r.versions].sort((a, b) => (a.consolidatedOn < b.consolidatedOn ? 1 : a.consolidatedOn > b.consolidatedOn ? -1 : 0));
  return compact({
    ...actFields(r, r.outlineNote, cutNote, versionsNote, annexesNote, writtenNote, preambleCut ? `The preamble is ${doc.preamble.length} characters: read_annex with annex "preamble" reads all of it.` : undefined),
    versions: sortedVersions.slice(0, MAX_VERSIONS).map((v) => ({ doc_id: v.docId, consolidated_on: v.consolidatedOn })),
    versions_total: r.versions.length,
    outline: outline.items.map((d) => {
      const points = pointsOf.get(d);
      return compact({
        kind: d.kind,
        label: d.label,
        name: d.name === "" ? undefined : d.name,
        depth: d.depth,
        first_article: d.firstArticle,
        last_article: d.lastArticle,
        point_count: points?.count,
        first_point: points?.first,
        last_point: points?.last,
      });
    }),
    outline_total: doc.outline.length,
    article_count: doc.articles.length,
    first_article: doc.articles[0]?.number,
    last_article: doc.articles[doc.articles.length - 1]?.number,
    point_count: doc.points.length === 0 ? undefined : numbered.length,
    text_count: doc.points.length === numbered.length ? undefined : doc.points.length - numbered.length,
    preamble: doc.preamble === "" ? undefined : preambleCut ? `${doc.preamble.slice(0, PREAMBLE_SHOWN).replace(/\s+\S*$/, "")} …` : doc.preamble,
    annexes: doc.annexes.slice(0, MAX_ANNEXES).map((a, index) =>
      compact({ index: index + 1, label: a.label, name: a.name === "" ? undefined : a.name, path: a.path.length === 0 ? undefined : [...a.path], chars: a.text.length }),
    ),
    annexes_total: doc.annexes.length,
  });
};

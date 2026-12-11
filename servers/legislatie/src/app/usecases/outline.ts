import { compact } from "@foreverworks/mcp-kit";

import { cutOutline } from "../../domain/outline.js";
import type { Documents } from "../documents.js";
import { actFields, type ActRequest, readAct } from "./common.js";

export const MAX_VERSIONS = 30;
export const MAX_DIVISIONS = 200;
export const MAX_ANNEXES = 50;

/** An act's shape: its consolidations, its divisions with their article ranges, and its annexes. */
export const actOutline = async (documents: Documents, request: ActRequest) => {
  const r = await readAct(documents, request);
  const { doc } = r;
  const outline = cutOutline(doc.outline, MAX_DIVISIONS);
  const cutNote =
    outline.kind === "depth"
      ? `The outline is long: it shows the divisions down to nesting depth ${outline.depth} (${outline.items.length} of ${doc.outline.length}). Read a range of articles, or search_in_act, to find what is inside them.`
      : outline.kind === "first"
        ? `The outline is long: it shows the first ${outline.items.length} of ${doc.outline.length} divisions.`
        : undefined;
  const versionsNote = r.versions.length > MAX_VERSIONS ? `Only the newest ${MAX_VERSIONS} of ${r.versions.length} consolidations are listed.` : undefined;
  const sortedVersions = [...r.versions].sort((a, b) => (a.consolidatedOn < b.consolidatedOn ? 1 : a.consolidatedOn > b.consolidatedOn ? -1 : 0));
  return compact({
    ...actFields(r, cutNote, versionsNote),
    versions: sortedVersions.slice(0, MAX_VERSIONS).map((v) => ({ doc_id: v.docId, consolidated_on: v.consolidatedOn })),
    versions_total: r.versions.length,
    outline: outline.items.map((d) => compact({ kind: d.kind, label: d.label, name: d.name === "" ? undefined : d.name, depth: d.depth, first_article: d.firstArticle, last_article: d.lastArticle })),
    outline_total: doc.outline.length,
    article_count: doc.articles.length,
    first_article: doc.articles[0]?.number,
    last_article: doc.articles[doc.articles.length - 1]?.number,
    preamble_chars: doc.preamble.length,
    annexes: doc.annexes.slice(0, MAX_ANNEXES).map((a) => a.label),
    annexes_total: doc.annexes.length,
  });
};

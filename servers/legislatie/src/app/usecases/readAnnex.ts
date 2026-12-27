import { compact } from "@foreverworks/mcp-kit";

import { findAnnex, pageOfText, parseDivisionPath } from "../../domain/parts.js";
import type { Documents } from "../documents.js";
import { actFields, type ActRequest, noted, readAct } from "./common.js";

/** What one call can carry: the same budget as read_articles. */
export const MAX_ANNEX_CHARS = 60_000;

export type ReadAnnexArgs = ActRequest & { readonly annex: string; readonly division: string | undefined; readonly offset: number; readonly notes: boolean };

/** One annex (or the preamble) of an act, a page of at most MAX_ANNEX_CHARS characters at a time. */
export const readAnnex = async (documents: Documents, args: ReadAnnexArgs) => {
  const division = args.division === undefined || args.division.trim() === "" ? [] : parseDivisionPath(args.division);
  const r = await readAct(documents, args);
  const { index, annex } = noted(r, () => findAnnex(r.doc, args.annex, division, { preambleRecorded: !r.unrecorded.includes("preamble") }));
  const page = pageOfText(annex.text, args.offset, MAX_ANNEX_CHARS);
  const truncated = page.next !== undefined;
  const notes = [
    truncated ? `The ${index === 0 ? "preamble" : "annex"} is ${annex.text.length} characters and a call carries at most ${MAX_ANNEX_CHARS}: ask again with offset ${page.next} for what follows.` : undefined,
    page.offset > 0 ? `This page starts at character ${page.offset}.` : undefined,
  ];
  return compact({
    ...actFields(r, ...notes),
    annex: compact({
      index,
      label: annex.label,
      name: annex.name === "" ? undefined : annex.name,
      path: [...annex.path],
      chars: annex.text.length,
    }),
    offset: page.offset,
    text: page.text,
    // The notes of an annex come with its first page only.
    notes: args.notes && page.offset === 0 && annex.notes.length > 0 ? [...annex.notes] : undefined,
    truncated,
    next_offset: page.next,
  });
};

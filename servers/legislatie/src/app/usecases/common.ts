import { compact, isIsoDate } from "@foreverworks/mcp-kit";

import { fail, inputError, notFound } from "../../domain/errors.js";
import { pageUrl, resolveAct } from "../../domain/acts.js";
import type { LegalDocument, Version } from "../../domain/types.js";
import { versionOn } from "../../domain/versions.js";
import type { Documents, Read } from "../documents.js";

/** Said with every answer about an act's text. */
export const AUTHENTIC_TEXT =
  "Only the text published in Monitorul Oficial is authentic. The consolidated form is the Portal Legislativ's own working text and can lag the latest amendments.";

/** The act a call is about, in the form it asked for. */
export type Resolved = {
  /** The page read: the base page, or an earlier consolidation's. */
  readonly doc: LegalDocument;
  readonly fetchedAt: number;
  /** Every consolidation of the act, newest first, from its base page. */
  readonly versions: readonly Version[];
  readonly asOf: string | undefined;
  /** What the reader should know about this form: a date later than the newest consolidation. */
  readonly note: string | undefined;
};

export type ActRequest = { readonly act: string; readonly asOf: string | undefined; readonly fresh: boolean | undefined };

const readOptions = (fresh: boolean | undefined): { readonly fresh: boolean } => ({ fresh: fresh === true });

/**
 * The page of the act in the form asked for. Without `asOf` it is the page of
 * the document id, which for a code's base id is its latest consolidation.
 * With `asOf` it is the consolidation in force that day, found in the versions
 * the base page lists.
 */
export const readAct = async (documents: Documents, request: ActRequest): Promise<Resolved> => {
  const docId = resolveAct(request.act);
  const base = await documents.read(docId, readOptions(request.fresh));
  const versions = base.doc.versions;
  if (request.asOf === undefined) return resolved(base, versions, undefined, undefined);
  if (!isIsoDate(request.asOf)) return fail(inputError(`as_of is a calendar date, YYYY-MM-DD, not "${request.asOf}"`));
  const chosen = versionOn(versions, request.asOf);
  if (chosen === undefined) {
    const earliest = [...versions].sort((a, b) => (a.consolidatedOn < b.consolidatedOn ? -1 : a.consolidatedOn > b.consolidatedOn ? 1 : 0))[0];
    return fail(
      notFound(
        earliest === undefined
          ? `The portal lists no consolidation of "${base.doc.title}", so there is no form of it as of ${request.asOf}. Read it without as_of (the page of document ${docId}, ${pageUrl(docId)}, is the form the portal serves now).`
          : `${request.asOf} is earlier than every consolidation the portal lists for "${base.doc.title}": the earliest is ${earliest.consolidatedOn}, document ${earliest.docId} (${pageUrl(earliest.docId)}), the oldest form the portal serves. Use as_of ${earliest.consolidatedOn} or later; the portal has nothing older to read.`,
      ),
    );
  }
  const read = chosen.docId === base.doc.docId ? base : await documents.read(chosen.docId, readOptions(request.fresh));
  const newest = versions.map((v) => v.consolidatedOn).sort().at(-1);
  const note =
    newest !== undefined && request.asOf > newest
      ? `The portal's newest consolidation is dated ${newest}; amendments published since may not be in it yet.`
      : undefined;
  return resolved(read, versions, request.asOf, note);
};

const resolved = (read: Read, versions: readonly Version[], asOf: string | undefined, note: string | undefined): Resolved => ({
  doc: read.doc,
  fetchedAt: read.fetchedAt,
  versions,
  asOf,
  note,
});

/** What every answer about an act's text carries; `extra` notes are joined to its own. */
export const actFields = (r: Resolved, ...extra: readonly (string | undefined)[]) =>
  compact({
    ok: true as const,
    doc_id: r.doc.docId,
    title: r.doc.title,
    url: pageUrl(r.doc.docId),
    form: r.doc.form.kind,
    consolidated_on: r.doc.form.kind === "consolidated" ? r.doc.form.consolidatedOn : undefined,
    as_of: r.asOf,
    fetched_at: new Date(r.fetchedAt).toISOString(),
    authentic_text: AUTHENTIC_TEXT,
    note: [r.note, ...extra].filter((s): s is string => s !== undefined).join(" ") || undefined,
  });

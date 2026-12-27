import { compact, isIsoDate } from "@foreverworks/mcp-kit";

import { asAppError, fail, inputError, notFound } from "../../domain/errors.js";
import { pageUrl } from "../../domain/acts.js";
import type { LegalDocument, Version } from "../../domain/types.js";
import { versionOn } from "../../domain/versions.js";
import type { Documents, Read, Unrecorded } from "../documents.js";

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
  /** What the reader should know about this form: a date later than the newest consolidation, and what the source says of it. */
  readonly note: string | undefined;
  /** What the reader of its outline should know besides. */
  readonly outlineNote: string | undefined;
  /** Read.edition. */
  readonly edition: string | undefined;
  /** Read.unrecorded: what the source did not record of this form. */
  readonly unrecorded: readonly Unrecorded[];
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
  const docId = await documents.resolve(request.act);
  if (request.asOf === undefined) {
    const read = await documents.read(docId, readOptions(request.fresh));
    return resolved(read, read.doc.versions, undefined, undefined);
  }
  const listing = await documents.listing(docId, readOptions(request.fresh));
  if (!isIsoDate(request.asOf)) return fail(inputError(`as_of is a calendar date, YYYY-MM-DD, not "${request.asOf}"`));
  const { versions } = listing.act;
  const chosen = versionOn(versions, request.asOf);
  if (chosen === undefined) {
    const earliest = [...versions].sort((a, b) => (a.consolidatedOn < b.consolidatedOn ? -1 : a.consolidatedOn > b.consolidatedOn ? 1 : 0))[0];
    const refusal = earliest === undefined ? documents.words.neverConsolidated(listing.act, request.asOf) : documents.words.beforeEarliest(listing.act, request.asOf, earliest);
    return fail(notFound(listing.undated === undefined ? refusal : `${refusal} ${listing.undated}`));
  }
  const read = await documents.at(listing, chosen, readOptions(request.fresh));
  const newest = versions.map((v) => v.consolidatedOn).sort().at(-1);
  const note = newest !== undefined && request.asOf > newest ? documents.words.afterNewest(newest) : undefined;
  return resolved(read, versions, request.asOf, note);
};

const resolved = (read: Read, versions: readonly Version[], asOf: string | undefined, note: string | undefined): Resolved => ({
  doc: read.doc,
  fetchedAt: read.fetchedAt,
  versions,
  asOf,
  note: [note, read.note].filter((s) => s !== undefined).join(" ") || undefined,
  outlineNote: read.outlineNote,
  edition: read.edition,
  unrecorded: read.unrecorded ?? [],
});

/** A sentence, ended. */
const ended = (text: string): string => (/[.!?:]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/**
 * A not_found about the form read: it says what the answer would have said of that form (r.note), since "there is no
 * such article" means one thing in a whole text and another in one that lacks some.
 */
export const notFoundIn = (r: Resolved, message: string): never => fail(notFound(r.note === undefined ? message : `${ended(message)} ${r.note}`));

/** `run`, with a not_found it fails with carrying what the answer would have said of the form read. */
export const noted = <T>(r: Resolved, run: () => T): T => {
  try {
    return run();
  } catch (thrown: unknown) {
    const error = asAppError(thrown);
    if (error?.kind === "not_found") return notFoundIn(r, error.message);
    throw thrown;
  }
};

/** What every answer about an act's text carries; `extra` notes are joined to its own. */
export const actFields = (r: Resolved, ...extra: readonly (string | undefined)[]) =>
  compact({
    ok: true as const,
    doc_id: r.doc.docId,
    title: r.doc.title,
    url: pageUrl(r.doc.docId),
    form: r.doc.form.kind,
    consolidated_on: r.doc.form.kind === "consolidated" ? r.doc.form.consolidatedOn : undefined,
    dated_on: r.doc.form.kind === "unrecorded" ? r.doc.form.dated : undefined,
    as_of: r.asOf,
    fetched_at: new Date(r.fetchedAt).toISOString(),
    authentic_text: AUTHENTIC_TEXT,
    note: [r.note, ...extra].filter((s): s is string => s !== undefined).join(" ") || undefined,
  });

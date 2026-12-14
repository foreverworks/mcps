import { fail, inputError, tooLarge as tooLargeError, unresolvedLinks } from "../../domain/errors.js";
import { matchesAny } from "../../domain/glob.js";
import { parseIndex } from "../../domain/indexing.js";
import type { Candidate } from "../../domain/links.js";
import { affectedTexts, extractLinks, resolveLinks, unresolvedOf } from "../../domain/links.js";
import { byteLength, contentProblem, deriveNote, type NoteRecord } from "../../domain/note.js";
import { pathProblem, stemOf } from "../../domain/path.js";
import type { LinkMode } from "../../domain/config.js";
import type { EventDraft, Op, WriteTx } from "../ports.js";

/** What every write of one call shares. */
export type WriteContext = {
  readonly layer: string;
  readonly links: LinkMode;
  readonly by: string;
  readonly at: Date;
  readonly maxBytes: number;
  /** The layer's index note patterns. */
  readonly indexes: readonly string[];
};

/** Refuses a path or a text that cannot be a note (`input`, `too_large`). */
export const requireNote = (path: string, content: string, maxBytes: number): void => {
  const problem = pathProblem(path) ?? contentProblem(content);
  if (problem !== undefined) return fail(inputError(problem));
  if (byteLength(content) > maxBytes) return fail(tooLargeError(`the note is ${byteLength(content)} bytes; the limit is ${maxBytes}`, maxBytes));
};

/**
 * What the feed records for a version: a new or revived note is `created`, a changed one `updated`, an archived
 * one `archived`, and a rename is one event at the new path naming the path it left (the archive of the old path
 * is the other half of the same rename and adds nothing).
 */
export const eventOf = (op: Op, archived: boolean, renamedFrom: string | undefined): EventDraft | undefined => {
  if (op === "rename") return archived || renamedFrom === undefined ? undefined : { kind: "renamed", fromPath: renamedFrom };
  if (archived) return { kind: "archived", fromPath: null };
  return { kind: op === "update" ? "updated" : "created", fromPath: null };
};

const asCandidate = (path: string, name: string | null, stem: string): Candidate => ({ path, name, stem });

/**
 * Writes the next version of a note: derives what the text says, settles its
 * links, refuses a strict layer's new dangling link, saves, and settles again
 * the links of other notes that named it (or its old name).
 *
 * `previous` is what the path held (live or archived). `batch` is other notes
 * arriving in the same import, which a strict layer counts as existing.
 */
export const saveNote = async (
  tx: WriteTx,
  ctx: WriteContext,
  args: { readonly path: string; readonly content: string; readonly op: Op; readonly archived: boolean; readonly previous: NoteRecord | undefined; readonly batch?: readonly Candidate[]; readonly alreadyLinked?: readonly string[]; readonly renamedFrom?: string },
): Promise<{ readonly note: NoteRecord; readonly unresolved: readonly string[] }> => {
  const { path, content, op, archived, previous } = args;
  const derived = deriveNote(path, content);
  const before = previous !== undefined && !previous.archived ? asCandidate(path, previous.name, stemOf(path)) : undefined;
  const self = archived ? undefined : asCandidate(path, derived.name, derived.stem);

  const targets = archived ? [] : extractLinks(derived.body);
  const others = targets.length === 0 ? [] : (await tx.candidates(ctx.layer, targets)).filter((c) => c.path !== path);
  const known = self === undefined ? others : [...others, self];
  const links = resolveLinks(targets, known);

  if (ctx.links === "strict" && !archived) {
    const already = new Set(args.alreadyLinked ?? (previous?.archived === false ? previous.links : []).map((l) => l.target));
    const dangling = unresolvedOf(resolveLinks(targets, [...known, ...(args.batch ?? [])])).filter((t) => !already.has(t));
    if (dangling.length > 0) return fail(unresolvedLinks(`layer "${ctx.layer}" is strict and ${path} links to notes that do not exist: ${dangling.join(", ")}`, dangling));
  }

  // An index note's list items are parsed in the same transaction; an archived note, and one no pattern names, keeps none.
  const indexEntries = archived || !matchesAny(ctx.indexes, path) ? [] : parseIndex(path, content);

  const note = await tx.save({ layer: ctx.layer, path, content, derived, version: (previous?.version ?? 0) + 1, archived, op, by: ctx.by, at: ctx.at, links, indexEntries, event: eventOf(op, archived, args.renamedFrom) });
  const texts = affectedTexts(before, self);
  if (texts.length > 0) await tx.reresolve(ctx.layer, texts);
  return { note, unresolved: unresolvedOf(links) };
};

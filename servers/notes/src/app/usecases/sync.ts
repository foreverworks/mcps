import type { LinkMode } from "../../domain/config.js";
import { asAppError, fail, inputError, tooLarge } from "../../domain/errors.js";
import { classifyFiles, missingUnderPrefix, planFile, type FileIn, type Refusal } from "../../domain/importing.js";
import type { Candidate } from "../../domain/links.js";
import { byteLength, deriveNote } from "../../domain/note.js";
import { folderPrefixProblem, pathProblem, prefixProblem, stemOf } from "../../domain/path.js";
import { caller, requireRight } from "../access.js";
import type { Deps, Exported, WriteTx } from "../ports.js";
import { saveNote, type WriteContext } from "./save.js";

export const DEFAULT_EXPORT = 100;
export const MAX_EXPORT = 500;
/** An export page stops once the notes in it pass this many bytes (the first note is always sent). */
export const EXPORT_BUDGET_BYTES = 4 * 1024 * 1024;
/** One import call takes at most this many bytes of text in all its files. */
export const IMPORT_BUDGET_BYTES = 8 * 1024 * 1024;

export const exportLayer = async (deps: Deps, a: { readonly layer: string; readonly since?: number; readonly limit?: number }) => {
  const who = await caller(deps);
  requireRight(who, a.layer, "read");
  const { files, hasMore } = await deps.store.exportPage(a.layer, a.since, Math.min(a.limit ?? DEFAULT_EXPORT, MAX_EXPORT), EXPORT_BUDGET_BYTES);
  return {
    layer: a.layer,
    files: files.map(({ path, content, sha256, version, archived }: Exported) => ({ path, content, sha256, version, archived })),
    next_cursor: files.at(-1)?.seq ?? a.since ?? 0,
    has_more: hasMore,
  };
};

type Counts = { created: number; updated: number; unchanged: number; archived: number };

const archiveIfLive = async (tx: WriteTx, ctx: WriteContext, path: string): Promise<boolean> => {
  const current = await tx.current(ctx.layer, path);
  if (current === undefined || current.archived) return false;
  await saveNote(tx, ctx, { path, content: current.content, op: "archive", archived: true, previous: current });
  return true;
};

const importOne = async (tx: WriteTx, ctx: WriteContext, file: FileIn & { readonly sha256: string }, batch: readonly Candidate[]): Promise<"created" | "updated" | "unchanged"> => {
  const current = await tx.current(ctx.layer, file.path);
  const plan = planFile(current === undefined ? undefined : { sha256: current.sha256, archived: current.archived }, file.sha256);
  if (plan === "unchanged") return "unchanged";
  const op = current === undefined ? "create" : current.archived ? "restore" : "update";
  await saveNote(tx, ctx, { path: file.path, content: file.content, op, archived: false, previous: current, batch });
  return plan === "create" ? "created" : "updated";
};

/** A refusal this server raised is a line of the answer; anything else is a bug and stays one. */
const refusal = (path: string, thrown: unknown): Refusal => {
  const known = asAppError(thrown);
  if (known === undefined) throw thrown;
  return { path, reason: `${known.kind}: ${known.message}` };
};

export const importFiles = async (
  deps: Deps,
  a: { readonly layer: string; readonly files: readonly FileIn[]; readonly deleted?: readonly string[]; readonly completePrefix?: string },
) => {
  const who = await caller(deps);
  requireRight(who, a.layer, "write");
  if (a.completePrefix !== undefined) {
    const problem = prefixProblem(a.completePrefix) ?? folderPrefixProblem(a.completePrefix);
    if (problem !== undefined) return fail(inputError(`complete_prefix: ${problem}`));
  }
  const total = a.files.reduce((sum, f) => sum + (typeof f.content === "string" ? byteLength(f.content) : 0), 0);
  if (total > IMPORT_BUDGET_BYTES) return fail(tooLarge(`the files hold ${total} bytes; one import takes at most ${IMPORT_BUDGET_BYTES}: send them in several calls`, IMPORT_BUDGET_BYTES));
  const links: LinkMode = who.config.layers[a.layer]?.links ?? "report";
  const ctx: WriteContext = { layer: a.layer, links, by: who.client, at: deps.now(), maxBytes: who.config.maxNoteBytes, indexes: who.config.layers[a.layer]?.indexes ?? [] };
  const { accepted, refused } = classifyFiles(a.files, ctx.maxBytes);
  const refusedAll: Refusal[] = [...refused];
  const counts: Counts = { created: 0, updated: 0, unchanged: 0, archived: 0 };
  const touched: string[] = [];

  // A strict layer counts the other notes of this call as existing, whatever order they come in.
  const batch: readonly Candidate[] = links === "strict" ? accepted.map((f) => ({ path: f.path, name: deriveNote(f.path, f.content).name, stem: stemOf(f.path) })) : [];
  for (const file of accepted) {
    try {
      const outcome = await deps.store.transaction((tx) => importOne(tx, ctx, file, batch));
      counts[outcome] += 1;
      if (outcome !== "unchanged") touched.push(file.path);
    } catch (thrown) {
      refusedAll.push(refusal(file.path, thrown));
    }
  }

  const named = new Set(a.files.map((f) => f.path));
  const toArchive = new Set<string>();
  for (const path of a.deleted ?? []) {
    const problem = pathProblem(path);
    if (problem !== undefined) refusedAll.push({ path, reason: `input: ${problem}` });
    else if (named.has(path)) refusedAll.push({ path, reason: "input: the path is in files and in deleted; the file wins" });
    else toArchive.add(path);
  }
  if (a.completePrefix !== undefined) {
    for (const path of missingUnderPrefix(a.completePrefix, await deps.store.livePaths(a.layer, a.completePrefix), named)) toArchive.add(path);
  }
  for (const path of toArchive) {
    try {
      if (await deps.store.transaction((tx) => archiveIfLive(tx, ctx, path))) counts.archived += 1;
    } catch (thrown) {
      refusedAll.push(refusal(path, thrown));
    }
  }

  const dangling = touched.length === 0 ? new Map<string, readonly string[]>() : await deps.store.unresolved(a.layer, touched);
  const warnings = touched.filter((p) => dangling.has(p)).map((path) => ({ path, unresolved_links: dangling.get(path) ?? [] }));
  return { layer: a.layer, ...counts, refused: refusedAll, warnings };
};

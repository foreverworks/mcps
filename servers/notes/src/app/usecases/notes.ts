import { exists, fail, inputError, notFound, stale } from "../../domain/errors.js";
import { checkBase } from "../../domain/versioning.js";
import { toView, type NoteRecord } from "../../domain/note.js";
import { pathProblem, prefixProblem } from "../../domain/path.js";
import { caller, layersToRead, requireRight, type Caller } from "../access.js";
import type { Deps, ListItem, Hit, Version } from "../ports.js";
import { requireNote, saveNote, type WriteContext } from "./save.js";

export const DEFAULT_LIST = 100;
export const MAX_LIST = 500;
/** A page of history stops once the versions in it pass this many bytes of text (the newest is always sent). */
export const HISTORY_BUDGET_BYTES = 4 * 1024 * 1024;

const writeContext = (deps: Deps, who: Caller, layer: string): WriteContext => ({
  layer,
  links: who.config.layers[layer]?.links ?? "report",
  by: who.client,
  at: deps.now(),
  maxBytes: who.config.maxNoteBytes,
  indexes: who.config.layers[layer]?.indexes ?? [],
});

const unresolvedNow = (note: NoteRecord): readonly string[] => note.links.filter((l) => l.resolved === null).map((l) => l.target);

export const getNote = async (deps: Deps, a: { readonly layer: string; readonly path: string }) => {
  const who = await caller(deps);
  requireRight(who, a.layer, "read");
  const note = await deps.store.get(a.layer, a.path);
  return note === undefined ? fail(notFound(`no note ${a.path} in layer ${a.layer}`)) : toView(note);
};

export const listNotes = async (
  deps: Deps,
  a: { readonly layer?: string; readonly type?: string; readonly prefix?: string; readonly since?: number; readonly includeArchived?: boolean; readonly limit?: number },
): Promise<{ readonly items: readonly ListItem[]; readonly next_cursor: number; readonly has_more: boolean }> => {
  const who = await caller(deps);
  const layers = layersToRead(who, a.layer);
  const problem = a.prefix === undefined ? undefined : prefixProblem(a.prefix);
  if (problem !== undefined) return fail(inputError(problem));
  if (layers.length === 0) return { items: [], next_cursor: a.since ?? 0, has_more: false };
  const { items, hasMore } = await deps.store.list({
    layers,
    type: a.type,
    prefix: a.prefix,
    since: a.since,
    includeArchived: a.includeArchived ?? false,
    limit: Math.min(a.limit ?? DEFAULT_LIST, MAX_LIST),
  });
  return { items, next_cursor: items.at(-1)?.seq ?? a.since ?? 0, has_more: hasMore };
};

export const searchNotes = async (deps: Deps, a: { readonly query: string; readonly layer?: string; readonly type?: string; readonly limit?: number }): Promise<{ readonly hits: readonly Hit[] }> => {
  const who = await caller(deps);
  const layers = layersToRead(who, a.layer);
  if (layers.length === 0) return { hits: [] };
  return { hits: await deps.store.search({ query: a.query, layers, type: a.type, limit: Math.min(a.limit ?? 20, 100) }) };
};

export const noteHistory = async (deps: Deps, a: { readonly layer: string; readonly path: string; readonly limit?: number }): Promise<{ readonly layer: string; readonly path: string; readonly versions: readonly Version[]; readonly has_more: boolean }> => {
  const who = await caller(deps);
  requireRight(who, a.layer, "read");
  const { versions, hasMore } = await deps.store.history(a.layer, a.path, Math.min(a.limit ?? 10, 100), HISTORY_BUDGET_BYTES);
  return versions.length === 0 ? fail(notFound(`no note ${a.path} in layer ${a.layer}`)) : { layer: a.layer, path: a.path, versions, has_more: hasMore };
};

const summary = (note: NoteRecord, changed: boolean, unresolved: readonly string[]) => ({
  layer: note.layer,
  path: note.path,
  version: note.version,
  sha256: note.sha256,
  archived: note.archived,
  seq: note.seq,
  changed,
  unresolved_links: unresolved,
});

export const putNote = async (deps: Deps, a: { readonly layer: string; readonly path: string; readonly content: string; readonly baseVersion: number }) => {
  const who = await caller(deps);
  requireRight(who, a.layer, "write");
  requireNote(a.path, a.content, who.config.maxNoteBytes);
  const ctx = writeContext(deps, who, a.layer);
  return deps.store.transaction(async (tx) => {
    const current = await tx.current(a.layer, a.path);
    const verdict = checkBase(current, a.baseVersion);
    if (verdict === "exists" && current !== undefined) return fail(exists(`${a.path} already exists in layer ${a.layer} at version ${current.version}`, toView(current)));
    if (verdict === "stale" && current !== undefined) return fail(stale(`${a.path} is at version ${current.version}, not ${a.baseVersion}`, toView(current)));
    if (verdict === "not_found") return fail(notFound(`no note ${a.path} in layer ${a.layer} to change; use base_version 0 to create it`));
    if (verdict === "change" && current !== undefined && !current.archived && current.content === a.content) return summary(current, false, unresolvedNow(current));
    const op = verdict === "create" ? (current === undefined ? "create" : "revive") : current?.archived === true ? "restore" : "update";
    const saved = await saveNote(tx, ctx, { path: a.path, content: a.content, op, archived: false, previous: current });
    return summary(saved.note, true, saved.unresolved);
  });
};

export const renameNote = async (deps: Deps, a: { readonly layer: string; readonly path: string; readonly newPath: string; readonly baseVersion: number }) => {
  const who = await caller(deps);
  requireRight(who, a.layer, "write");
  const problem = pathProblem(a.newPath);
  if (problem !== undefined) return fail(inputError(`new_path: ${problem}`));
  if (a.newPath === a.path) return fail(inputError("new_path is the path it already has"));
  const ctx = writeContext(deps, who, a.layer);
  return deps.store.transaction(async (tx) => {
    const current = await tx.current(a.layer, a.path);
    if (current === undefined) return fail(notFound(`no note ${a.path} in layer ${a.layer}`));
    // The version comes first: a writer that lost a race to an archive learns it is stale, with the current note.
    if (current.version !== a.baseVersion) return fail(stale(`${a.path} is at version ${current.version}, not ${a.baseVersion}`, toView(current)));
    if (current.archived) return fail(notFound(`no live note ${a.path} in layer ${a.layer}`));
    const target = await tx.current(a.layer, a.newPath);
    if (target !== undefined && !target.archived) return fail(exists(`${a.newPath} already exists in layer ${a.layer} at version ${target.version}`, toView(target)));
    await saveNote(tx, ctx, { path: a.path, content: current.content, op: "rename", archived: true, previous: current });
    // The moved note keeps the links it had: a strict layer does not refuse a rename for them.
    const saved = await saveNote(tx, ctx, { path: a.newPath, content: current.content, op: "rename", archived: false, previous: target, alreadyLinked: current.links.map((l) => l.target), renamedFrom: a.path });
    return { ...summary(saved.note, true, saved.unresolved), renamed_from: a.path };
  });
};

export const archiveNote = async (deps: Deps, a: { readonly layer: string; readonly path: string; readonly baseVersion: number }) => {
  const who = await caller(deps);
  requireRight(who, a.layer, "write");
  const ctx = writeContext(deps, who, a.layer);
  return deps.store.transaction(async (tx) => {
    const current = await tx.current(a.layer, a.path);
    if (current === undefined) return fail(notFound(`no note ${a.path} in layer ${a.layer}`));
    if (current.version !== a.baseVersion) return fail(stale(`${a.path} is at version ${current.version}, not ${a.baseVersion}`, toView(current)));
    if (current.archived) return summary(current, false, []);
    const saved = await saveNote(tx, ctx, { path: a.path, content: current.content, op: "archive", archived: true, previous: current });
    return summary(saved.note, true, []);
  });
};

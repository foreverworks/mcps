import { once } from "@foreverworks/mcp-kit";

import { fail, inputError } from "../../domain/errors.js";
import type { NotesConfig } from "../../domain/config.js";
import { matchesAny } from "../../domain/glob.js";
import { parseIndex, type IndexEntry } from "../../domain/indexing.js";
import { pathProblem } from "../../domain/path.js";
import { caller, requireRight } from "../access.js";
import type { Deps, IndexCursor, Store } from "../ports.js";

export const DEFAULT_INDEX = 500;
export const MAX_INDEX = 2000;

const sameEntries = (a: readonly IndexEntry[], b: readonly IndexEntry[]): boolean => a.length === b.length && a.every((e, i) => JSON.stringify(e) === JSON.stringify(b[i]));

/**
 * Brings the entries of every configured layer in step with the config and the
 * notes as they are now: every live note a pattern names is parsed again, and
 * entries kept for a note no pattern names (or an archived one) are dropped; a
 * note whose stored entries already equal what its text gives is left alone.
 * Writes keep entries current by themselves; this covers what they cannot, an
 * `indexes` list added or changed in the config after the notes were written.
 *
 * It is the server's own work, not a caller's, so it uses no client's rights, and
 * it runs once per process (a failure is tried again on the next call). The
 * composition root hands it out as `Deps.caughtUp`.
 */
export const makeCatchUp = (config: () => Promise<NotesConfig>, store: Store): (() => Promise<void>) =>
  once(async () => {
    const { layers } = await config();
    for (const [layer, { indexes }] of Object.entries(layers)) {
      const wanted = indexes.length === 0 ? [] : (await store.livePaths(layer, "")).filter((p) => matchesAny(indexes, p));
      const paths = new Set([...wanted, ...(await store.indexedPaths(layer))]);
      for (const path of paths) {
        await store.transaction(async (tx) => {
          const current = await tx.current(layer, path);
          const entries = current === undefined || current.archived || !matchesAny(indexes, path) ? [] : parseIndex(path, current.content);
          if (!sameEntries(await tx.indexEntries(layer, path), entries)) await tx.setIndexEntries(layer, path, entries);
        });
      }
    }
  });

export const indexEntries = async (deps: Deps, a: { readonly layer: string; readonly indexPath?: string; readonly target?: string; readonly section?: string; readonly limit?: number; readonly after?: IndexCursor }) => {
  const who = await caller(deps);
  requireRight(who, a.layer, "read");
  for (const [name, value] of [["index_path", a.indexPath], ["target", a.target]] as const) {
    const problem = value === undefined ? undefined : pathProblem(value);
    if (problem !== undefined) return fail(inputError(`${name}: ${problem}`));
  }
  await deps.caughtUp();
  const { entries, hasMore } = await deps.store.index({ layer: a.layer, indexPath: a.indexPath, target: a.target, section: a.section, limit: Math.min(a.limit ?? DEFAULT_INDEX, MAX_INDEX), after: a.after });
  const last = entries[entries.length - 1];
  return {
    layer: a.layer,
    entries: entries.map((e) => ({ index_path: e.indexPath, section: e.section, position: e.position, title: e.title, target: e.target, href: e.href, hook: e.hook, line: e.line })),
    has_more: hasMore,
    /** Where the next page starts, to pass back as `after`; null on the last page. */
    next: hasMore && last !== undefined ? { index_path: last.indexPath, position: last.position } : null,
  };
};

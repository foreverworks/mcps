import { fail, inputError } from "../../domain/errors.js";
import { matchesAny } from "../../domain/glob.js";
import { parseIndex } from "../../domain/indexing.js";
import { pathProblem } from "../../domain/path.js";
import { caller, requireRight, type Caller } from "../access.js";
import type { Deps } from "../ports.js";

export const DEFAULT_INDEX = 500;
export const MAX_INDEX = 2000;

/** Per process and layer: the entries have been brought in step with the config. */
const settled = new WeakMap<Deps, Map<string, Promise<void>>>();

/**
 * Brings the entries of a layer in step with the config and the notes as they
 * are now: every live note a pattern names is parsed again, and entries kept
 * for a note no pattern names (or an archived one) are dropped. Writes keep
 * entries current by themselves; this covers what they cannot, an `indexes`
 * list added or changed in the config after the notes were written. It runs
 * once per process and layer, before the first read of entries.
 */
const settle = (deps: Deps, who: Caller, layer: string): Promise<void> => {
  const byLayer = settled.get(deps) ?? new Map<string, Promise<void>>();
  settled.set(deps, byLayer);
  const known = byLayer.get(layer);
  if (known !== undefined) return known;
  const patterns = who.config.layers[layer]?.indexes ?? [];
  const run = async (): Promise<void> => {
    const wanted = patterns.length === 0 ? [] : (await deps.store.livePaths(layer, "")).filter((p) => matchesAny(patterns, p));
    const paths = new Set([...wanted, ...(await deps.store.indexedPaths(layer))]);
    for (const path of paths) {
      await deps.store.transaction(async (tx) => {
        const current = await tx.current(layer, path);
        const entries = current === undefined || current.archived || !matchesAny(patterns, path) ? [] : parseIndex(path, current.content);
        await tx.setIndexEntries(layer, path, entries);
      });
    }
  };
  const promise = run();
  byLayer.set(layer, promise);
  promise.catch(() => byLayer.delete(layer));
  return promise;
};

export const indexEntries = async (deps: Deps, a: { readonly layer: string; readonly indexPath?: string; readonly target?: string; readonly section?: string; readonly limit?: number }) => {
  const who = await caller(deps);
  requireRight(who, a.layer, "read");
  for (const [name, value] of [["index_path", a.indexPath], ["target", a.target]] as const) {
    const problem = value === undefined ? undefined : pathProblem(value);
    if (problem !== undefined) return fail(inputError(`${name}: ${problem}`));
  }
  await settle(deps, who, a.layer);
  const { entries, hasMore } = await deps.store.index({ layer: a.layer, indexPath: a.indexPath, target: a.target, section: a.section, limit: Math.min(a.limit ?? DEFAULT_INDEX, MAX_INDEX) });
  return {
    layer: a.layer,
    entries: entries.map((e) => ({ index_path: e.indexPath, section: e.section, position: e.position, title: e.title, target: e.target, href: e.href, hook: e.hook, line: e.line })),
    has_more: hasMore,
  };
};

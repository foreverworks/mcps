import type { Deps } from "../../app/ports.js";
import type { ManifestEntry } from "../store.js";
import { globMatcher } from "./glob.js";
import { folderOf, open, walk } from "./select.js";

export type TreeArgs = {
  readonly path: string;
  readonly folderId: string;
  readonly depth: number;
  readonly glob: readonly string[];
  readonly includeFolders: boolean;
  readonly limit: number;
  readonly asOf: string;
};

/** One item as a listing shows it. */
export const listing = (entry: ManifestEntry) => ({
  id: entry.id,
  mimeType: entry.mimeType,
  size: entry.size,
  modified: entry.modifiedTime,
  state: entry.state,
});

const byPath = (a: { readonly rel: string; readonly entry: ManifestEntry }, b: { readonly rel: string; readonly entry: ManifestEntry }): number =>
  a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0;

/** Everything under a folder, as flat entries with paths relative to it, sorted by path. */
export const driveTree = async (deps: Deps, args: TreeArgs) => {
  const { view, freshness } = await open(deps, args.asOf);
  const folder = folderOf(view, args);
  const matches = globMatcher(args.glob);
  const chosen = walk(view, folder.id, { maxDepth: args.depth })
    .filter((node) => (args.includeFolders || !node.entry.folder) && matches(node.rel))
    .sort(byPath);
  const shown = chosen.slice(0, args.limit);
  return {
    replica: freshness,
    folder: { id: folder.id, path: folder.entry?.path ?? "" },
    entries: shown.map((node) => ({ path: node.rel, ...listing(node.entry) })),
    counts: {
      matched: chosen.length,
      returned: shown.length,
      files: chosen.filter((n) => !n.entry.folder).length,
      folders: chosen.filter((n) => n.entry.folder).length,
    },
    truncated: chosen.length > shown.length,
  };
};

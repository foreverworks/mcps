import { kindOf } from "./kinds.js";

/**
 * Keeping a collection in step with a notes server: which notes belong to which
 * collection, what one burst of changes asks for, and what a full comparison
 * would index and remove. Pure: nothing here reads a clock, a socket or a database.
 */

/** One place in a notes server whose notes are mirrored into a collection. */
export type Follow = {
  readonly layer: string;
  /** "" for the whole layer, else a folder ending in "/". */
  readonly prefix: string;
  /** Whether notes in folders below the prefix belong to it too. */
  readonly recursive: boolean;
  readonly collection: string;
  /** The absolute folder that note paths are rooted at in the collection's sources, without a trailing "/". */
  readonly sourceRoot: string;
};

/** What the notes server says of a change (its change feed's `change` event). */
export type FeedEvent = {
  readonly seq: number;
  readonly layer: string;
  readonly path: string;
  readonly from_path: string | null;
  readonly version: number;
  readonly kind: "created" | "updated" | "renamed" | "archived";
  readonly actor: string;
  readonly at: string;
};

/** The part of a note's path below the follow's prefix, or undefined when the note is not the follow's. */
const below = (follow: Follow, path: string): string | undefined => {
  if (!path.startsWith(follow.prefix)) return undefined;
  const rest = path.slice(follow.prefix.length);
  if (rest === "" || rest.endsWith("/")) return undefined;
  if (!follow.recursive && rest.includes("/")) return undefined;
  // A folder walk never lists a name that starts with a dot, so neither does a feed: the same documents either way.
  if (rest.split("/").some((part) => part.startsWith("."))) return undefined;
  return kindOf(rest) === undefined ? undefined : rest;
};

/**
 * The source a note is stored under: the follow's root and the note's path below its prefix. It is the string
 * index_path gives for the same file in a folder mirrored under that root, so a file pass and the feed write one document.
 */
export const sourceFor = (follow: Follow, layer: string, path: string): string | undefined => {
  if (layer !== follow.layer) return undefined;
  const rest = below(follow, path);
  return rest === undefined ? undefined : `${follow.sourceRoot}/${rest}`;
};

/** The note path a source stands for in a follow (sourceFor's inverse), or undefined for a source that is not one the follow writes. */
export const pathOfSource = (follow: Follow, source: string): string | undefined => {
  if (!source.startsWith(`${follow.sourceRoot}/`)) return undefined;
  const path = follow.prefix + source.slice(follow.sourceRoot.length + 1);
  return sourceFor(follow, follow.layer, path) === source ? path : undefined;
};

/** One note to bring up to date in one follow, and when the change that asked for it was made. */
export type Work = {
  /** Index into the follows. */
  readonly follow: number;
  readonly path: string;
  readonly source: string;
  /** The `at` of the newest event that touched this note. */
  readonly at: string;
  readonly seq: number;
};

export type Planned = {
  readonly work: readonly Work[];
  /** The newest sequence number seen: where the cursor goes once the work is done. */
  readonly last: number | undefined;
  /** Events whose notes no follow covers. */
  readonly ignored: number;
  /** Events that were for a note already named by a newer one in the batch. */
  readonly merged: number;
};

/**
 * What a burst of events asks for. Each event touches its note, and a rename touches the note's old path too; a
 * note touched several times is brought up to date once, from what the server holds when the work runs, so the
 * order of the events does not matter and the newest one's time is the one that counts. A note no follow covers
 * is ignored, but its event still moves `last`.
 */
export const planBatch = (follows: readonly Follow[], events: readonly FeedEvent[]): Planned => {
  const newest = new Map<string, Work>();
  let ignored = 0;
  let merged = 0;
  let last: number | undefined;
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  for (const event of ordered) {
    last = Math.max(last ?? 0, event.seq);
    let covered = false;
    for (const path of event.from_path === null ? [event.path] : [event.path, event.from_path]) {
      follows.forEach((follow, index) => {
        const source = sourceFor(follow, event.layer, path);
        if (source === undefined) return;
        covered = true;
        const key = `${index}\u0000${source}`;
        if (newest.has(key)) merged += 1;
        newest.set(key, { follow: index, path, source, at: event.at, seq: event.seq });
      });
    }
    if (!covered) ignored += 1;
  }
  // Oldest change first, so what was asked first is done first.
  return { work: [...newest.values()].sort((a, b) => a.seq - b.seq), last, ignored, merged };
};

/** A note as the server lists it. */
export type ListedNote = { readonly path: string; readonly sha256: string };

/** A document as the collection stores it, with how its text was read. */
export type StoredDocument = { readonly source: string; readonly sha256: string; readonly extraction: string };

export type ReconcilePlan = {
  /** Notes to read and index: not stored, stored with another sha256, or stored read another way than indexing would read them now. */
  readonly index: readonly { readonly path: string; readonly source: string }[];
  readonly unchanged: number;
  /** Stored documents under the follow that no listed note covers. Empty whenever `refused` is set. */
  readonly prune: readonly { readonly path: string; readonly source: string }[];
  /** Why nothing is pruned, when something would have been. */
  readonly refused?: string;
};

/** Removing more than this share of what is stored under a root, and more than `MASS_REMOVAL_FLOOR` documents, is refused. */
export const MASS_REMOVAL_SHARE = 0.5;
export const MASS_REMOVAL_FLOOR = 10;

/**
 * What one full comparison does for one follow. Pruning is the only step that loses anything, so it needs a
 * listing that is whole, one that is not empty while the collection holds documents under the root (a server
 * that answers with nothing, a layer it cannot show or a wrong prefix must not empty the collection), and a
 * share of removals that is not most of what is stored. `wantedExtraction` says how indexing would read a
 * source now, so a document read another way (an older pipeline) is indexed again though its text is the same.
 */
export const planReconcile = (
  follow: Follow,
  notes: readonly ListedNote[],
  stored: readonly StoredDocument[],
  listingComplete: boolean,
  wantedExtraction: (source: string) => string,
): ReconcilePlan => {
  const have = new Map(stored.map((d) => [d.source, d]));
  const covered = new Map<string, string>();
  for (const note of notes) {
    const source = sourceFor(follow, follow.layer, note.path);
    if (source !== undefined) covered.set(source, note.sha256);
  }
  const index = [...covered]
    .filter(([source, sha]) => {
      const doc = have.get(source);
      return doc === undefined || doc.sha256 !== sha || doc.extraction !== wantedExtraction(source);
    })
    .map(([source]) => ({ path: pathOfSource(follow, source) ?? "", source }));
  const candidates = stored.flatMap((d) => {
    const path = pathOfSource(follow, d.source);
    return path === undefined || covered.has(d.source) ? [] : [{ path, source: d.source }];
  });
  const owned = stored.filter((d) => pathOfSource(follow, d.source) !== undefined).length;
  const base = { index, unchanged: covered.size - index.length };
  if (candidates.length === 0) return { ...base, prune: [] };
  if (!listingComplete) return { ...base, prune: [], refused: `the listing did not complete, so none of the ${candidates.length} documents that no note covers were removed` };
  if (covered.size === 0)
    return { ...base, prune: [], refused: `the server lists no note for this follow while the collection holds ${owned} documents under ${follow.sourceRoot}, so none were removed` };
  if (candidates.length > MASS_REMOVAL_FLOOR && candidates.length > owned * MASS_REMOVAL_SHARE)
    return { ...base, prune: [], refused: `${candidates.length} of the ${owned} documents under ${follow.sourceRoot} are covered by no note, which is more than half: none were removed (is source_root a folder this follow owns?)` };
  return { ...base, prune: candidates };
};

/** What a write finds at its path. */
export type Existing = { readonly version: number; readonly archived: boolean };

export type BaseVerdict =
  /** No live note: a new one (version 1, or the next after an archived one). */
  | "create"
  /** The base is the current version: change it. */
  | "change"
  /** base_version 0 on a live note. */
  | "exists"
  /** The note moved on since the client read it. */
  | "stale"
  /** A base above 0 and no note at all. */
  | "not_found";

/**
 * The optimistic-concurrency rule of put, rename and archive: base_version 0
 * creates (also over an archived note), any other must be the current version.
 */
export const checkBase = (existing: Existing | undefined, base: number): BaseVerdict => {
  if (base === 0) return existing === undefined || existing.archived ? "create" : "exists";
  if (existing === undefined) return "not_found";
  return existing.version === base ? "change" : "stale";
};

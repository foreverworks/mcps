import type { FeedEvent, ListedNote } from "../../domain/follow.js";

/** One note as the notes server holds it now. */
export type NoteState =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly archived: boolean;
      readonly content: string;
      readonly sha256: string;
      readonly version: number;
      /** When it last changed, by the notes server's clock. */
      readonly updatedAt: string;
      /** Its frontmatter's type (or metadata.type) and name, as the notes server reads them. */
      readonly type?: string | undefined;
      readonly name?: string | undefined;
    };

/** A page of live notes, without their text. */
export type NotePage = { readonly items: readonly ListedNote[]; readonly nextCursor: number; readonly hasMore: boolean };

/** What a feed's stream says: a change, or that the replay is over and `cursor` is where the feed is now. */
export type FeedMessage = { readonly kind: "ready"; readonly cursor: number } | { readonly kind: "change"; readonly event: FeedEvent };

/** A stream that is open, or the news that the cursor asked for is older than the events the server keeps. */
export type FeedOpen = { readonly gone: true } | { readonly gone: false; readonly messages: AsyncIterable<FeedMessage> };

/**
 * A notes server, as the follower needs it: its change feed, one note, and a listing. Failures to reach it or
 * answers that are errors are thrown; a note that does not exist is an answer.
 */
export type NotesFeed = {
  /** Opens the layer's stream after `since` (from now when none). Ends when the connection does, or when `signal` aborts. */
  readonly open: (layer: string, since: number | undefined, signal: AbortSignal) => Promise<FeedOpen>;
  readonly get: (layer: string, path: string) => Promise<NoteState>;
  /** Live notes of a layer under a prefix, oldest change first, from the cursor a previous page gave (0 for the first). */
  readonly list: (layer: string, options: { readonly prefix: string; readonly since: number }) => Promise<NotePage>;
};

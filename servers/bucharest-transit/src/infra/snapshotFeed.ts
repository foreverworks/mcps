import type { FeedPort, Loaded } from "../app/ports.js";
import type { Indexed } from "./snapshot.js";

/**
 * The feed on a Worker: a FeedPort over a follower of the data pointer, which
 * loads the snapshot (`decodeIndex`) into memory and keeps answering from the
 * old one while a new one loads. Nothing here fetches or parses a feed.
 */

/** What a follower hands back: the snapshot in use, and why it is not the newest when it is not. */
export type Followed = { readonly value: Indexed; readonly stale?: string | undefined };

const loadedOf = ({ value, stale }: Followed): Loaded => (stale === undefined ? value : { ...value, stale });

/**
 * `current` follows the pointer (one small read a minute at most); `peek`, when
 * the follower has one, says what is in memory without reading anything, and
 * otherwise the last answer of `loaded` does.
 */
export const makeSnapshotFeed = (current: () => Promise<Followed>, peek?: () => Followed | undefined): FeedPort => {
  let last: Loaded | undefined;
  return {
    loaded: async () => {
      last = loadedOf(await current());
      return last;
    },
    peek: () => {
      const followed = peek?.();
      return followed === undefined ? last : loadedOf(followed);
    },
  };
};

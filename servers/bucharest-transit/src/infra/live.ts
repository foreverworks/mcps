import { liveFetch } from "@foreverworks/mcp-kit";

import { apiError, fail } from "../domain/errors.js";

/**
 * One GTFS-Realtime feed read over the network: the bytes of a FeedMessage,
 * fetched at most once per `freshMs`, every caller in that time sharing one
 * read. A failed read is forgotten at once, so the next caller tries again.
 */

export type LiveOptions = { readonly url: string; readonly fetch?: typeof fetch; readonly userAgent?: string };

/** The feed's bytes, or an api error naming `what` ("the service alerts"). */
export const readFeed = async (what: string, { url, fetch: fetcher = liveFetch, userAgent = "" }: LiveOptions): Promise<Uint8Array> => {
  const response = await fetcher(url, { headers: userAgent === "" ? {} : { "user-agent": userAgent }, signal: AbortSignal.timeout(20_000) }).catch((thrown: unknown) =>
    fail(apiError(0, `${what} could not be read: ${thrown instanceof Error ? thrown.message : String(thrown)}`)),
  );
  if (!response.ok) fail(apiError(response.status, `${what} answered HTTP ${response.status}`));
  return new Uint8Array(await response.arrayBuffer());
};

/** `read`, shared by every caller for `freshMs` after it starts. */
export const sharedFor = <T>(now: () => number, freshMs: number, read: () => Promise<T>): (() => Promise<T>) => {
  let last: { at: number; read: Promise<T> } | undefined;
  return () => {
    if (last === undefined || now() - last.at >= freshMs) {
      const attempt = { at: now(), read: read() };
      last = attempt;
      attempt.read.catch(() => {
        if (last === attempt) last = undefined;
      });
    }
    return last.read;
  };
};

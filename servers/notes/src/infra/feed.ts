import type pg from "pg";

import type { NoteEvent } from "../domain/events.js";

/** The channel every write notifies, with the seq of its newest event as the text. */
export const CHANNEL = "notes_events";

export type Feed = {
  /** Calls the listener with each batch of new events until the returned function is called. The first listener starts the connection and rejects when it cannot be made. */
  readonly watch: (listener: (events: readonly NoteEvent[]) => void) => Promise<() => void>;
};

export type FeedSource = {
  /** A connection of its own, connected. */
  readonly connect: () => Promise<pg.Client>;
  /** The events after a cursor, oldest first, of every layer. */
  readonly after: (since: number, limit: number) => Promise<readonly NoteEvent[]>;
  readonly head: () => Promise<number>;
  readonly log: (line: string) => void;
  /** How long to wait before trying to reconnect, doubling up to the second number. */
  readonly retryMs?: readonly [number, number];
  /** How often to look anyway, in case a notification was lost. */
  readonly pollMs?: number;
};

const PAGE = 500;

/**
 * One LISTEN connection for the whole process, fanned out in process to every open stream, long poll and
 * subscription. A notification only says "look": the events are read from the table after the last one seen,
 * so a notification that is lost, coalesced or missed while reconnecting costs nothing but a delay. The
 * connection is made for the first listener and ended with the last; once up, it reconnects on its own.
 */
export const makeFeed = (source: FeedSource): Feed => {
  const [retryMin, retryMax] = source.retryMs ?? [500, 30_000];
  const listeners = new Set<(events: readonly NoteEvent[]) => void>();
  let client: pg.Client | undefined;
  let starting: Promise<void> | undefined;
  let cursor = 0;
  let timer: NodeJS.Timeout | undefined;
  let retry: NodeJS.Timeout | undefined;
  let draining = false;
  let again = false;
  let generation = 0;

  const dispatch = (events: readonly NoteEvent[]): void => {
    for (const listener of [...listeners]) {
      try {
        listener(events);
      } catch (error: unknown) {
        source.log(`notes: a feed listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  const drain = async (): Promise<void> => {
    if (draining) {
      again = true;
      return;
    }
    draining = true;
    try {
      do {
        again = false;
        for (;;) {
          const events = await source.after(cursor, PAGE);
          if (events.length === 0) break;
          cursor = events.at(-1)?.seq ?? cursor;
          dispatch(events);
          if (events.length < PAGE) break;
        }
      } while (again);
    } catch (error: unknown) {
      source.log(`notes: reading the change feed failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      draining = false;
    }
  };

  const release = async (c: pg.Client | undefined): Promise<void> => {
    if (c === undefined) return;
    c.removeAllListeners();
    c.on("error", () => undefined);
    await c.end().catch(() => undefined);
  };

  /** Connects, listens, and settles the cursor: after LISTEN, so no event falls between the two. */
  const connect = async (first: boolean): Promise<void> => {
    const mine = generation;
    const c = await source.connect();
    if (mine !== generation) return release(c);
    c.on("notification", () => void drain());
    c.on("error", (error: Error) => lost(c, error));
    c.on("end", () => lost(c, new Error("the connection ended")));
    try {
      await c.query(`LISTEN ${CHANNEL}`);
    } catch (error: unknown) {
      // A connection that cannot listen is not kept: it would stay open, and unreachable, until the process ends.
      await release(c);
      throw error;
    }
    // The feed was stopped while LISTEN was in flight: this connection belongs to nobody.
    if (mine !== generation) return release(c);
    client = c;
    if (first) cursor = await source.head();
    else await drain();
  };

  const lost = (c: pg.Client, error: Error): void => {
    if (client !== c) return;
    client = undefined;
    source.log(`notes: the change feed's connection was lost (${error.message}); reconnecting`);
    void release(c);
    reconnect(retryMin);
  };

  const reconnect = (delay: number): void => {
    if (listeners.size === 0) return;
    const mine = generation;
    retry = setTimeout(() => {
      retry = undefined;
      if (mine !== generation) return;
      connect(false).catch((error: unknown) => {
        source.log(`notes: reconnecting the change feed failed: ${error instanceof Error ? error.message : String(error)}`);
        reconnect(Math.min(delay * 2, retryMax));
      });
    }, delay);
    retry.unref();
  };

  const start = async (): Promise<void> => {
    await connect(true);
    if (source.pollMs !== 0) {
      timer = setInterval(() => void drain(), source.pollMs ?? 30_000);
      timer.unref();
    }
  };

  const stop = async (): Promise<void> => {
    generation += 1;
    clearInterval(timer);
    clearTimeout(retry);
    timer = undefined;
    retry = undefined;
    const c = client;
    client = undefined;
    await release(c);
  };

  return {
    watch: async (listener) => {
      listeners.add(listener);
      let unwatched = false;
      try {
        // The first listener starts the connection; the ones that come while it starts wait for the same attempt.
        starting ??= start().catch(async (error: unknown) => {
          starting = undefined;
          await stop();
          throw error;
        });
        await starting;
      } catch (error: unknown) {
        listeners.delete(listener);
        throw error;
      }
      return () => {
        if (unwatched) return;
        unwatched = true;
        listeners.delete(listener);
        if (listeners.size === 0) {
          starting = undefined;
          void stop();
        }
      };
    },
  };
};

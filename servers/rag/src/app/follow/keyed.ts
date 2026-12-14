/**
 * Runs work one at a time per key, in the order it was asked: two calls for the same source never overlap, and
 * work on different keys does not wait. A failure of one call does not hold up the next.
 */
export const makeKeyedLock = (): { readonly run: <T>(key: string, work: () => Promise<T>) => Promise<T> } => {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run: (key, work) => {
      const before = tails.get(key) ?? Promise.resolve();
      const mine = before.then(work, work);
      const tail = mine.catch(() => undefined);
      tails.set(key, tail);
      // The last in line clears the key, so the map holds only what is waiting.
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return mine;
    },
  };
};

/** `work` over every item, at most `limit` at a time, each result in its item's place. `work` answers its failures as results: one that throws ends the call. */
export const mapLimit = async <A, B>(items: readonly A[], limit: number, work: (item: A) => Promise<B>): Promise<B[]> => {
  const out = new Array<B>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const at = next;
      next += 1;
      if (at >= items.length) return;
      out[at] = await work(items[at] as A);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

/**
 * Collects what arrives for `windowMs` after the first item, then hands it all over at once; what arrives while
 * that is handled waits for the next window. So a burst of changes is one batch, and a single one waits at most
 * the window.
 */
export type Window<T> = {
  readonly add: (item: T) => void;
  /** Hands over what is held now, without waiting for the window. */
  readonly flush: () => void;
  /** Drops the timer; what is held stays held. */
  readonly stop: () => void;
};

export type Timers = {
  readonly set: (run: () => void, ms: number) => unknown;
  readonly clear: (handle: unknown) => void;
};

export const REAL_TIMERS: Timers = { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as NodeJS.Timeout) };

export const makeWindow = <T>(windowMs: number, emit: (items: readonly T[]) => void, timers: Timers = REAL_TIMERS): Window<T> => {
  let held: T[] = [];
  let timer: unknown;
  const flush = (): void => {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
    if (held.length === 0) return;
    const batch = held;
    held = [];
    emit(batch);
  };
  return {
    add: (item) => {
      held.push(item);
      timer ??= timers.set(flush, windowMs);
    },
    flush,
    stop: () => {
      if (timer !== undefined) timers.clear(timer);
      timer = undefined;
    },
  };
};

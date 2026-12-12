import type { Sleep } from "./http.js";
import { take, type Bucket } from "./serve/limits.js";

/** Injected by tests; real time otherwise. */
export type PacerClock = { readonly sleep?: Sleep; readonly now?: () => number };

/**
 * What a pacer is for, when its process is one of many that share an upstream
 * (a Cloudflare Worker's isolates; nothing on Node reads these).
 * `key` names the upstream: pacers with the same key share their slots, one
 * without a key paces only its own process. `maxWaitMs` is the deadline: a
 * call whose turn would come later than that is refused before it is sent,
 * as a timeout, which is what the same call meets on Node when it waits past
 * its request's timeout (the fetch's signal runs out while it queues).
 */
export type PacerOptions = { readonly key?: string; readonly maxWaitMs?: number };

/**
 * Where a pacer's turns come from when its process is not the only one:
 * the wait before a call with this key may start, in milliseconds, or a
 * rejection (a refusal or a failure to ask). Undefined when there is nothing
 * to ask, and the pacer paces its own process. Only a Worker sets one
 * (worker.ts, from its MCP_PACER binding); on Node there is none.
 */
export type SlotSource = (key: string, gapMs: number, maxWaitMs: number | undefined) => Promise<number> | undefined;

const source: { current?: SlotSource } = {};

/** The keys of the pacers made so far, so that a Worker can say which upstreams its pacing covers. */
const keys = new Set<string>();

/** Every key a pacer has been made with in this process, in the order they were first used. */
export const pacedKeys = (): readonly string[] => [...keys];

/** Sets the slot source every keyed pacer asks from its next call on; undefined takes it away. */
export const useSlotSource = (slots: SlotSource | undefined): void => {
  if (slots === undefined) delete source.current;
  else source.current = slots;
};

/** How a call that would wait past its deadline is refused: the error an aborted fetch rejects with when its timeout runs out. */
export const pacerTimeout = (): Error => new DOMException("The operation was aborted due to timeout", "TimeoutError");

const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One call at a time, their starts at least `gapMs` apart, across every caller
 * in the process. For an API that throttles bursts rather than volume: both
 * delivery apps refuse calls fired back to back (each adapter sets its own gap),
 * and ANAF's VAT registry allows one request a second per client. A failed
 * call does not stall the queue behind it.
 *
 * On a Cloudflare Worker with the MCP_PACER binding, a pacer with a `key`
 * takes its turns from the upstream's Durable Object instead (worker.ts,
 * sharedPacer.ts), so the starts are spaced across every isolate; there the
 * pacer spaces starts and does not wait for the call before to end.
 */
export const makePacer = (gapMs: number, { sleep = realSleep, now = Date.now, key, maxWaitMs }: PacerClock & PacerOptions = {}) => {
  let lastStart = 0;
  let queue: Promise<unknown> = Promise.resolve();
  if (key !== undefined) keys.add(key);
  const local = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      const wait = lastStart + gapMs - now();
      if (wait > 0) await sleep(wait);
      lastStart = now();
      return fn();
    });
    queue = run.catch(() => undefined);
    return run;
  };
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const turn = key === undefined ? undefined : source.current?.(key, gapMs, maxWaitMs);
    if (turn === undefined) return local(fn);
    return turn.then(async (waitMs) => {
      if (waitMs > 0) await sleep(waitMs);
      return fn();
    });
  };
};

/** At most `burst` at once, then `ratePerSec`: any window of W seconds sees at most burst + rate x W calls. */
export type Pace = { readonly ratePerSec: number; readonly burst: number };

export type Throttle = <T>(run: () => Promise<T>) => Promise<T>;

export type ThrottleClock = {
  /** Milliseconds. */
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<unknown>;
};

/**
 * An API's documented rate limit, kept on this side of the wire: a token bucket
 * (the same `take` the HTTP transport limits its own callers with), and callers
 * wait their turn in order. For an API that limits VOLUME per window (Oblio,
 * Notion) rather than bursts (`makePacer`). Waiting here costs the same time as
 * a 429 and its backoff, and wastes no request; a 429 on a write is a refused
 * document. Per process: under a service, every session it serves shares it.
 */
export const makeThrottle = (pace: Pace, { now, sleep }: ThrottleClock): Throttle => {
  let bucket: Bucket | undefined;
  /** The queue: each caller waits for the one before it to get its turn. */
  let turn: Promise<void> = Promise.resolve();

  const admitted = async (): Promise<void> => {
    for (;;) {
      const step = take(bucket, now(), pace);
      bucket = step.bucket;
      if (step.allowed) return;
      await sleep(step.retryAfterSec * 1000);
    }
  };

  return async <T>(run: () => Promise<T>): Promise<T> => {
    const mine = turn.then(admitted);
    turn = mine;
    await mine;
    return run();
  };
};

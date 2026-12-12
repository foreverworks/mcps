import { pacerTimeout, type SlotSource } from "./pacer.js";

/**
 * A pacer every isolate of a Cloudflare Worker shares. makePacer (pacer.ts)
 * spaces one process's calls to an upstream; a Worker runs in many isolates
 * at once, each pacing alone, and Cloudflare's Rate Limiting bindings count
 * too loosely to hold an upstream to one call a second. So each upstream gets
 * one Durable Object, `UpstreamPacer`, named after the pacer's key: every
 * isolate asks it for a slot, it hands them out in the order it is asked,
 * `gapMs` apart, and the isolate waits until its slot before it calls.
 *
 * The object holds one number, when the next slot opens, in memory: nothing
 * else is needed to space calls, and nothing is stored. Evicted after it has
 * been idle, it starts again with the next slot open, which is right, since
 * the last call was long ago. A caller whose slot would come after its
 * deadline, or behind MAX_QUEUED others, is refused without taking a slot and
 * meets the error a timed-out fetch rejects with (pacerTimeout), as the same
 * call does on Node when it queues past its request's timeout.
 */

/** The binding a Worker declares for the pacer's Durable Object namespace. */
export const PACER_BINDING = "MCP_PACER";

/** The Durable Object class a Worker's module exports for it (worker.ts re-exports UpstreamPacer). */
export const PACER_CLASS = "UpstreamPacer";

/** Most calls one upstream may have waiting for their slot at once: past that, a caller is refused rather than queued. */
export const MAX_QUEUED = 64;

/** The longest deadline a caller may ask for, and the widest gap: five minutes. */
export const MAX_WAIT_MS = 300_000;

/** What a caller asks for: a slot `gapMs` after the one before, no later than `maxWaitMs` from now. */
export type SlotAsk = { readonly gapMs: number; readonly maxWaitMs: number };

/** The slot, as the wait before it; or why there is none, and how long the wait would have been. */
export type SlotAnswer = { readonly waitMs: number } | { readonly refused: "deadline" | "queue"; readonly waitMs: number };

/** All an upstream's object keeps: when its next slot opens, in milliseconds since the epoch. */
export type PacerState = { readonly next: number };

/** One ask, answered at `now`: the slot and the state after it, or a refusal that leaves the state as it was. */
export const reserveSlot = (state: PacerState, now: number, ask: SlotAsk): { readonly state: PacerState; readonly answer: SlotAnswer } => {
  const at = Math.max(now, state.next);
  const waitMs = at - now;
  if (waitMs > ask.maxWaitMs) return { state, answer: { refused: "deadline", waitMs } };
  if (ask.gapMs > 0 && Math.ceil(waitMs / ask.gapMs) >= MAX_QUEUED) return { state, answer: { refused: "queue", waitMs } };
  return { state: { next: at + ask.gapMs }, answer: { waitMs } };
};

const isDuration = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_WAIT_MS;

/** An ask as the object receives it, or undefined for anything else. */
export const askOf = (raw: unknown): SlotAsk | undefined => {
  const ask = raw as Partial<Record<keyof SlotAsk, unknown>> | null;
  return isDuration(ask?.gapMs) && isDuration(ask.maxWaitMs) ? { gapMs: ask.gapMs, maxWaitMs: ask.maxWaitMs } : undefined;
};

/**
 * The Durable Object: one per upstream, named after the pacer's key. A plain
 * class with `fetch`, as the runtime takes one, so that nothing here imports
 * the runtime's own modules. Requests reach it one at a time, so the order
 * it answers in is the order it was asked in.
 */
export class UpstreamPacer {
  #state: PacerState = { next: 0 };

  constructor(_ctx?: unknown, _env?: unknown) {}

  async fetch(request: Request): Promise<Response> {
    const ask = askOf(await request.json().catch(() => undefined));
    if (ask === undefined) return new Response(`a slot is asked for with {"gapMs", "maxWaitMs"}, each 0 to ${MAX_WAIT_MS}\n`, { status: 400 });
    const step = reserveSlot(this.#state, Date.now(), ask);
    this.#state = step.state;
    return Response.json(step.answer);
  }
}

/** What the Worker's `env` holds for a Durable Object namespace binding, as far as the pacer uses it. */
export type PacerNamespace = {
  readonly idFromName: (name: string) => unknown;
  readonly get: (id: never) => { readonly fetch: (input: string, init?: RequestInit) => Promise<Response> };
};

export const isPacerNamespace = (value: unknown): value is PacerNamespace =>
  typeof (value as Partial<PacerNamespace> | null)?.idFromName === "function" && typeof (value as Partial<PacerNamespace> | null)?.get === "function";

/**
 * The slot source (pacer.ts) of a Worker with the binding: each key's object,
 * asked once per call. A stub is made for each call, since the runtime ties
 * one to the request that made it and refuses it in another (the object's id
 * is the same every time). The isolate waits as long as the object says from
 * when the answer arrives, so a call never starts before its slot, however
 * far the isolate is from the object; it may start later by the answer's
 * trip back. `deadlineMs` is the deadline of a pacer that names none: the Worker's
 * request time limit.
 */
export const sharedSlots =
  (namespace: PacerNamespace, deadlineMs: number): SlotSource =>
  async (key, gapMs, maxWaitMs) => {
    const ask: SlotAsk = { gapMs: Math.min(gapMs, MAX_WAIT_MS), maxWaitMs: Math.min(maxWaitMs ?? deadlineMs, MAX_WAIT_MS) };
    const response = await namespace
      .get(namespace.idFromName(key) as never)
      .fetch("https://upstream-pacer/slot", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ask) })
      .catch((cause: unknown) => {
        throw new Error(`the shared pacer for ${key} did not answer: ${cause instanceof Error ? cause.message : String(cause)}`);
      });
    if (!response.ok) throw new Error(`the shared pacer for ${key} answered ${response.status}: ${(await response.text()).trim()}`);
    const answer = (await response.json()) as SlotAnswer;
    if ("refused" in answer) throw pacerTimeout();
    return answer.waitMs;
  };

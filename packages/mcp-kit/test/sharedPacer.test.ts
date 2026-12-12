import { afterEach, describe, expect, it } from "vitest";

import { makePacer, useSlotSource } from "../src/pacer.js";
import { askOf, MAX_QUEUED, MAX_WAIT_MS, type PacerContext, type PacerNamespace, reserveSlot, sharedSlots, UpstreamPacer } from "../src/sharedPacer.js";

/** A Durable Object namespace as a Worker's env holds one: one object per name, reached by fetch. */
const namespaceOf = (): PacerNamespace & { readonly objects: Map<string, UpstreamPacer> } => {
  const objects = new Map<string, UpstreamPacer>();
  return {
    objects,
    idFromName: (name) => name,
    get: (id: never) => ({
      fetch: (input, init) => {
        const name = id as string;
        const object = objects.get(name) ?? new UpstreamPacer();
        objects.set(name, object);
        return object.fetch(new Request(input, init));
      },
    }),
  };
};

afterEach(() => useSlotSource(undefined));

describe("reserveSlot", () => {
  it("hands out slots in order, gapMs apart, from now when nothing waits", () => {
    const ask = { gapMs: 1000, maxWaitMs: 20_000 };
    const first = reserveSlot({ next: 0 }, 5_000, ask);
    expect(first.answer).toEqual({ waitMs: 0 });
    const second = reserveSlot(first.state, 5_010, ask);
    expect(second.answer).toEqual({ waitMs: 990 });
    expect(reserveSlot(second.state, 9_000, ask)).toEqual({ state: { next: 10_000 }, answer: { waitMs: 0 } });
  });

  it("refuses a caller whose slot would come after its deadline, and keeps the slot for the next", () => {
    const state = { next: 30_000 };
    expect(reserveSlot(state, 5_000, { gapMs: 1000, maxWaitMs: 20_000 })).toEqual({ state, answer: { refused: "deadline", waitMs: 25_000 } });
    expect(reserveSlot(state, 5_000, { gapMs: 1000, maxWaitMs: 25_000 }).answer).toEqual({ waitMs: 25_000 });
  });

  it("refuses a caller with MAX_QUEUED others ahead of it", () => {
    const ask = { gapMs: 10, maxWaitMs: 300_000 };
    const step = (state: { next: number }, n: number): { next: number } => (n === 0 ? state : step(reserveSlot(state, 0, ask).state, n - 1));
    const full = step({ next: 0 }, MAX_QUEUED);
    expect(reserveSlot(full, 0, ask).answer).toEqual({ refused: "queue", waitMs: MAX_QUEUED * 10 });
  });

  it("reads an ask only as two durations within bounds", () => {
    expect(askOf({ gapMs: 1000, maxWaitMs: 20_000 })).toEqual({ gapMs: 1000, maxWaitMs: 20_000 });
    for (const bad of [undefined, null, {}, { gapMs: -1, maxWaitMs: 1 }, { gapMs: 1, maxWaitMs: Number.NaN }, { gapMs: 1, maxWaitMs: 300_001 }, { gapMs: "1", maxWaitMs: 1 }]) {
      expect(askOf(bad)).toBeUndefined();
    }
  });
});

describe("UpstreamPacer", () => {
  it("answers a slot as JSON, and a malformed ask with a 400", async () => {
    const pacer = new UpstreamPacer();
    const slot = await pacer.fetch(new Request("https://pacer/slot", { method: "POST", body: JSON.stringify({ gapMs: 1000, maxWaitMs: 5000 }) }));
    expect(await slot.json()).toEqual({ waitMs: 0 });
    const next = (await (await pacer.fetch(new Request("https://pacer/slot", { method: "POST", body: JSON.stringify({ gapMs: 1000, maxWaitMs: 5000 }) }))).json()) as { waitMs: number };
    expect(next.waitMs).toBeGreaterThan(900);
    expect((await pacer.fetch(new Request("https://pacer/slot", { method: "POST", body: "not json" }))).status).toBe(400);
  });
});

/** A Durable Object's storage as far as the pacer uses it, and how often it was written. */
const storageOf = (): { readonly storage: NonNullable<PacerContext["storage"]>; readonly values: Map<string, unknown>; readonly writes: string[] } => {
  const values = new Map<string, unknown>();
  const writes: string[] = [];
  return { values, writes, storage: { get: async (key) => values.get(key), put: async (key, value) => void (values.set(key, value), writes.push(key)) } };
};

const slotOf = async (pacer: UpstreamPacer, gapMs = 1000): Promise<number> =>
  ((await (await pacer.fetch(new Request("https://pacer/slot", { method: "POST", body: JSON.stringify({ gapMs, maxWaitMs: 60_000 }) }))).json()) as { waitMs: number }).waitMs;

describe("UpstreamPacer storage", () => {
  it("writes only when a slot leaves a caller waiting, so an uncontended pacer writes nothing", async () => {
    const { storage, writes } = storageOf();
    const pacer = new UpstreamPacer({ storage });
    expect(await slotOf(pacer)).toBe(0);
    expect(writes).toEqual([]);
    expect(await slotOf(pacer)).toBeGreaterThan(900);
    expect(writes).toEqual(["next"]);
  });

  it("keeps the slots it gave when it is restarted over the same storage", async () => {
    const { storage } = storageOf();
    const before = new UpstreamPacer({ storage });
    await slotOf(before);
    await slotOf(before);
    expect(await slotOf(before)).toBeGreaterThan(1900);
    const after = new UpstreamPacer({ storage, blockConcurrencyWhile: (callback) => callback() });
    const next = await slotOf(after);
    // The third caller sleeps about two gaps; the restarted object's caller comes a gap after it, not at once.
    expect(next).toBeGreaterThan(2900);
  });

  it("starts with the next slot open when nothing was stored", async () => {
    expect(await slotOf(new UpstreamPacer({ storage: storageOf().storage }))).toBe(0);
  });
});

describe("a pacer on the shared slots", () => {
  it("refuses a gap over the longest, rather than shortening it", async () => {
    useSlotSource(sharedSlots(namespaceOf(), 30_000));
    await expect(makePacer(MAX_WAIT_MS + 1, { key: "upstream" })(async () => 1)).rejects.toThrow("takes a gap of at most 300000 ms");
  });

  it("spaces the calls of pacers that stand for two isolates, one object per key", async () => {
    const namespace = namespaceOf();
    useSlotSource(sharedSlots(namespace, 30_000));
    // Two pacers with one key are what two isolates of a Worker hold: each would queue alone.
    const isolates = [makePacer(60, { key: "upstream" }), makePacer(60, { key: "upstream" })];
    const other = makePacer(60, { key: "elsewhere" });
    const started: number[] = [];
    const call = (pace: (typeof isolates)[number]): Promise<void> => pace(async () => void started.push(performance.now()));
    await Promise.all([call(isolates[0]!), call(isolates[1]!), call(isolates[0]!), call(isolates[1]!), call(other)]);
    expect([...namespace.objects.keys()].sort()).toEqual(["elsewhere", "upstream"]);
    const upstream = started.slice(0, 5).sort((a, b) => a - b);
    // Four calls on one key and one on another: the four are spaced, the fifth is free.
    const gaps = upstream.slice(1).map((at, i) => at - upstream[i]!);
    expect(gaps.filter((gap) => gap >= 55)).toHaveLength(3);
  });

  it("refuses a call past its deadline as a timed-out fetch, and runs nothing", async () => {
    useSlotSource(sharedSlots(namespaceOf(), 30_000));
    const pace = makePacer(1000, { key: "slow", maxWaitMs: 1500 });
    const ran: number[] = [];
    const calls = [1, 2, 3].map((n) => pace(async () => void ran.push(n)));
    const results = await Promise.allSettled(calls);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
    const refusal = (results[2] as PromiseRejectedResult).reason as DOMException;
    expect([refusal.name, refusal.message]).toEqual(["TimeoutError", "The operation was aborted due to timeout"]);
    expect(ran).toEqual([1, 2]);
  });

  it("paces a pacer without a key, or with no slot source, in its own process", async () => {
    const asked: string[] = [];
    useSlotSource((key) => (asked.push(key), Promise.resolve(0)));
    await makePacer(0)(async () => 1);
    expect(asked).toEqual([]);
    useSlotSource(undefined);
    await makePacer(0, { key: "upstream" })(async () => 1);
    expect(asked).toEqual([]);
  });

  it("says which key failed when its object does not answer", async () => {
    const broken: PacerNamespace = { idFromName: (name) => name, get: () => ({ fetch: () => Promise.reject(new Error("overloaded")) }) };
    useSlotSource(sharedSlots(broken, 30_000));
    await expect(makePacer(10, { key: "upstream" })(async () => 1)).rejects.toThrow("the shared pacer for upstream did not answer: overloaded");
  });
});

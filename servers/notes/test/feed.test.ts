import { EventEmitter } from "node:events";

import type pg from "pg";
import { describe, expect, it } from "vitest";

import { makeFeed, type FeedSource } from "../src/infra/feed.js";

/** A connection that listens when told to, and records that it was ended. */
const fakeClient = (query: () => Promise<unknown>) => {
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, { query, ended: 0, end: async () => void (client.ended += 1) });
  return client;
};

const sourceOf = (connect: () => Promise<pg.Client>): FeedSource => ({ connect, after: async () => [], head: async () => 0, log: () => undefined, pollMs: 0 });

describe("the feed's one connection", () => {
  it("is ended, not kept, when LISTEN fails, and the first listener is told", async () => {
    const made = [fakeClient(async () => Promise.reject(new Error("permission denied")))];
    const feed = makeFeed(sourceOf(async () => made[0] as unknown as pg.Client));
    await expect(feed.watch(() => undefined)).rejects.toThrow(/permission denied/);
    expect(made[0]?.ended).toBe(1);
  });

  it("is ended when the last listener left while a reconnection's LISTEN was still in flight", async () => {
    let release: () => void = () => undefined;
    const first = fakeClient(async () => undefined);
    const second = fakeClient(() => new Promise((resolve) => (release = () => resolve(undefined))));
    const queue = [first, second];
    const feed = makeFeed({ ...sourceOf(async () => queue.shift() as unknown as pg.Client), retryMs: [5, 5] });
    const unwatch = await feed.watch(() => undefined);
    // The first connection is lost; the feed starts a second, whose LISTEN waits.
    first.emit("end");
    await new Promise((resolve) => setTimeout(resolve, 60));
    unwatch();
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(second.ended).toBe(1);
  });
});

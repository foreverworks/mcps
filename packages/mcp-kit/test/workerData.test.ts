import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

import { describe, expect, it, vi } from "vitest";

import { bucketOf, d1Of, DATA_BINDING, followPointer, gunzipInto, parsePointer, type DataBucket, type DataPointer } from "../src/worker.js";
import { COLD_WAIT_MS, MAX_DATA_BYTES } from "../src/workerData.js";

const SHA = "a".repeat(64);
const pointerText = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ format: "demo/1", built_at: "2026-12-01T03:00:00Z", key: "demo/blue.bin", bytes: 5, sha256: SHA, source: { url: "https://example.com/data" }, ...over });

const streamOf = (bytes: Uint8Array, chunk = 7): ReadableStream<Uint8Array> => {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
};
const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const object = (bytes: Uint8Array) => ({ body: streamOf(bytes), size: bytes.length, etag: "e" });

describe("bindings", () => {
  it("hands back the binding, or says what to declare", () => {
    const bucket = { get: async () => null };
    expect(bucketOf({ [DATA_BINDING]: bucket })).toBe(bucket);
    expect(() => bucketOf({})).toThrow("MCP_DATA is not bound: declare it in worker.json and bind it in the deployment");
    expect(() => bucketOf(undefined, "OTHER")).toThrow(/OTHER is not bound/);
    expect(() => bucketOf({ MCP_DATA: "x" })).toThrow(/not an R2 bucket binding/);
    const db = { prepare: () => undefined, batch: async () => [] };
    expect(d1Of({ MCP_DB_BLUE: db }, "MCP_DB_BLUE")).toBe(db);
    expect(() => d1Of({}, "MCP_DB_GREEN")).toThrow(/MCP_DB_GREEN is not bound/);
    expect(() => d1Of({ MCP_DB_GREEN: {} }, "MCP_DB_GREEN")).toThrow(/not a D1 database binding/);
  });
});

describe("parsePointer", () => {
  it("reads an object pointer and a D1 pointer", () => {
    expect(parsePointer(pointerText())).toEqual({ format: "demo/1", built_at: "2026-12-01T03:00:00Z", key: "demo/blue.bin", bytes: 5, sha256: SHA, source: { url: "https://example.com/data" } });
    const d1 = parsePointer(JSON.stringify({ format: "demo/2", built_at: "2026-12-01T03:00:00.123Z", binding: "MCP_DB_BLUE", source: {} }));
    expect(d1).toEqual({ format: "demo/2", built_at: "2026-12-01T03:00:00.123Z", binding: "MCP_DB_BLUE", source: {} });
  });

  it("refuses what is not a pointer, each field by name", () => {
    expect(() => parsePointer("{")).toThrow(/not JSON/);
    expect(() => parsePointer("[]")).toThrow(/not a JSON object/);
    expect(() => parsePointer(pointerText({ format: "demo" }))).toThrow(/format/);
    expect(() => parsePointer(pointerText({ built_at: "yesterday" }))).toThrow(/built_at/);
    expect(() => parsePointer(pointerText({ source: "x" }))).toThrow(/source/);
    expect(() => parsePointer(pointerText({ key: undefined }))).toThrow(/key/);
    expect(() => parsePointer(pointerText({ key: "../x" }))).toThrow(/key/);
    expect(() => parsePointer(pointerText({ key: "/demo/blue.bin" }))).toThrow(/key/);
    expect(() => parsePointer(pointerText({ key: "other/blue.bin" }))).toThrow(/key other\/blue.bin is not under demo\//);
    expect(() => parsePointer(pointerText({ bytes: -1 }))).toThrow(/bytes/);
    expect(() => parsePointer(pointerText({ bytes: 1.5 }))).toThrow(/bytes/);
    expect(() => parsePointer(pointerText({ sha256: "ABC" }))).toThrow(/sha256/);
    expect(() => parsePointer(pointerText({ binding: "MCP_DB_BLUE" }))).toThrow(/holds one of the two/);
    expect(() => parsePointer(JSON.stringify({ format: "demo/1", built_at: "2026-12-01T03:00:00Z", binding: "not ok", source: {} }))).toThrow(/binding/);
  });
});

describe("gunzipInto", () => {
  const data = text("the quick brown fox jumps over the lazy dog".repeat(50));

  it("fills one array of exactly the pointer's size, whatever the chunking", async () => {
    const out = await gunzipInto(streamOf(gzipSync(data), 5), data.length);
    expect(Buffer.from(out).equals(Buffer.from(data))).toBe(true);
    expect(out.buffer.byteLength).toBe(data.length);
  });

  it("throws when the object is longer or shorter than said, or not gzip", async () => {
    await expect(gunzipInto(streamOf(gzipSync(data)), data.length - 1)).rejects.toThrow(/longer than the/);
    await expect(gunzipInto(streamOf(gzipSync(data)), data.length + 1)).rejects.toThrow(/is \d+ bytes, not the/);
    await expect(gunzipInto(streamOf(text("plain")), 5)).rejects.toThrow();
  });
});

describe("gunzipInto, stopping the source", () => {
  // Bytes that do not compress, so the gzip is long enough that the source is still being read when a failure comes.
  const data = ((): Uint8Array => {
    let x = 123_456_789;
    return Uint8Array.from({ length: 50_000 }, () => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), x & 255));
  })();
  /** A stream of the gzip that says when it was cancelled. */
  const watched = (bytes: Uint8Array, stallAfter?: number, chunk = 1024) => {
    const seen = { cancelled: false, pulled: 0 };
    let at = 0;
    const body = new ReadableStream<Uint8Array>({
      // A source that stalls after a few chunks, as a slow R2 read does, so a failure always comes while it has more to send.
      pull: async (controller) => {
        seen.pulled += 1;
        if (stallAfter !== undefined && seen.pulled > stallAfter) return new Promise<void>(() => undefined);
        if (at >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(at, at + chunk));
        at += chunk;
      },
      cancel: () => void (seen.cancelled = true),
    });
    return { body, seen };
  };

  it("cancels the source when the object is longer than said, corrupt, or the size is not one", async () => {
    const gz = gzipSync(data);
    const long = watched(gz, 8);
    await expect(gunzipInto(long.body, 100)).rejects.toThrow(/longer than/);
    expect(long.seen.cancelled).toBe(true);
    const corrupt = watched(Uint8Array.from([...gz.slice(0, 10), ...new Uint8Array(60_000).fill(7)]), 8);
    await expect(gunzipInto(corrupt.body, data.length)).rejects.toThrow();
    expect(corrupt.seen.cancelled).toBe(true);
    for (const size of [-1, 1.5, Number.NaN, MAX_DATA_BYTES + 1]) {
      const bad = watched(gz);
      await expect(gunzipInto(bad.body, size)).rejects.toThrow(/is not a size/);
      expect(bad.seen.cancelled).toBe(true);
      expect(bad.seen.pulled).toBe(0);
    }
  });

  it("does not cancel a source it read to the end", async () => {
    const whole = watched(gzipSync(data));
    expect((await gunzipInto(whole.body, data.length)).length).toBe(data.length);
    expect(whole.seen.cancelled).toBe(false);
  });
});

/** A bucket of named objects that counts its reads, and a clock the test moves. */
const fixture = () => {
  const objects = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const bucket: DataBucket = {
    get: async (key) => {
      reads.push(key);
      const bytes = objects.get(key);
      return bytes === undefined ? null : object(bytes);
    },
  };
  const clock = { at: 1_000_000 };
  const publish = (slot: string, built: string, format = "demo/1"): void => {
    objects.set(`demo/${slot}.bin`, text(`data ${slot}`));
    objects.set("demo/current.json", text(pointerText({ format, built_at: built, key: `demo/${slot}.bin`, bytes: 0, sha256: createHash("sha256").update(slot).digest("hex") })));
  };
  return { objects, reads, bucket, clock, publish };
};

describe("followPointer", () => {
  const make = (f: ReturnType<typeof fixture>, load?: (b: DataBucket, p: DataPointer) => Promise<string>) => {
    const loads: string[] = [];
    const follower = followPointer<string>({
      server: "demo",
      formats: ["demo/1"],
      ttlMs: 60_000,
      now: () => f.clock.at,
      load:
        load ??
        (async (bucket, pointer) => {
          loads.push(pointer.key ?? "");
          return new TextDecoder().decode(await new Response((await bucket.get(pointer.key ?? ""))?.body).arrayBuffer());
        }),
    });
    follower.bind(f.bucket);
    return { follower, loads };
  };

  it("reads the pointer once a minute, and loads only when the data changed", async () => {
    const f = fixture();
    f.publish("blue", "2026-12-01T03:00:00Z");
    const { follower, loads } = make(f);
    expect((await follower.current()).value).toBe("data blue");
    f.clock.at += 30_000;
    await follower.current();
    expect(f.reads.filter((k) => k === "demo/current.json")).toHaveLength(1);
    f.clock.at += 31_000;
    expect((await follower.current()).value).toBe("data blue");
    expect(f.reads.filter((k) => k === "demo/current.json")).toHaveLength(2);
    expect(loads).toEqual(["demo/blue.bin"]);
    f.publish("green", "2026-12-02T03:00:00Z");
    f.clock.at += 61_000;
    const answer = await follower.current();
    expect(answer.value).toBe("data green");
    expect(answer.pointer.built_at).toBe("2026-12-02T03:00:00Z");
    expect(answer.stale).toBeUndefined();
    expect(loads).toEqual(["demo/blue.bin", "demo/green.bin"]);
    expect(follower.peek()?.value).toBe("data green");
  });

  it("answers from the old data while a load is in flight, and runs one load at a time", async () => {
    const f = fixture();
    f.publish("blue", "2026-12-01T03:00:00Z");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    const { follower } = make(f, async (_bucket, pointer) => {
      started += 1;
      if (pointer.key === "demo/green.bin") await gate;
      return pointer.key ?? "";
    });
    expect((await follower.current()).value).toBe("demo/blue.bin");
    f.publish("green", "2026-12-02T03:00:00Z");
    f.clock.at += 61_000;
    const loading = follower.current();
    await Promise.resolve();
    expect((await follower.current()).value).toBe("demo/blue.bin");
    expect((await follower.current()).value).toBe("demo/blue.bin");
    release();
    expect((await loading).value).toBe("demo/green.bin");
    expect(started).toBe(2);
  });

  /** Moves the fixture's clock and the timers on together, a step at a time. */
  const passing = async (f: ReturnType<typeof fixture>, ms: number) => {
    for (let gone = 0; gone < ms; gone += 25) {
      f.clock.at += 25;
      await vi.advanceTimersByTimeAsync(25);
    }
  };

  it("with nothing held, waits for another request's load on its own timer, and one request takes over a load that never ends", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.publish("blue", "2026-12-01T03:00:00Z");
      let started = 0;
      let release: () => void = () => undefined;
      const { follower } = make(f, async (_bucket, pointer) => {
        started += 1;
        // The first load belongs to a request that ended: it never settles. The one taking over is let go by hand.
        if (started === 1) await new Promise(() => undefined);
        if (started === 2) await new Promise<void>((resolve) => (release = resolve));
        return `${pointer.key ?? ""} #${started}`;
      });
      void follower.current();
      const waiting = Array.from({ length: 8 }, () => follower.current());
      await passing(f, COLD_WAIT_MS - 100);
      expect(started).toBe(1);
      await passing(f, 200);
      expect(started).toBe(2);
      // The one that took over restarted every wait: nobody else loads while it runs, however long it takes.
      await passing(f, COLD_WAIT_MS - 200);
      expect(started).toBe(2);
      release();
      await passing(f, 50);
      expect([...new Set((await Promise.all(waiting)).map((answer) => answer.value))]).toEqual(["demo/blue.bin #2"]);
      expect(started).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the requests waiting for a load that failed its error, and lets the next request try again", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.publish("blue", "2026-12-01T03:00:00Z");
      let started = 0;
      const { follower } = make(f, async () => {
        started += 1;
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        if (started === 1) throw new Error("the object is corrupt");
        return "data";
      });
      const first = follower.current().catch((error: unknown) => String(error));
      const waiting = Array.from({ length: 8 }, () => follower.current().catch((error: unknown) => String(error)));
      await passing(f, 3_100);
      expect([...new Set(await Promise.all([first, ...waiting]))]).toEqual(["Error: demo: there is no data to answer with: the object is corrupt"]);
      expect(started).toBe(1);
      const next = follower.current();
      await passing(f, 3_100);
      expect((await next).value).toBe("data");
      expect(started).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps what a slow load taken over still brings, for its own request and for the steady stream of calls after it", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.publish("blue", "2026-12-01T03:00:00Z");
      let started = 0;
      const { follower } = make(f, async (_bucket, pointer) => {
        started += 1;
        const mine = started;
        await new Promise((resolve) => setTimeout(resolve, 25_000));
        return `${pointer.key ?? ""} #${mine}`;
      });
      const answers: string[] = [];
      const first = follower.current().then((answer) => answer.value);
      for (let call = 0; call < 35; call += 1) {
        void follower.current().then(
          (answer) => answers.push(answer.value),
          () => answers.push("error"),
        );
        await passing(f, 2_000);
      }
      expect(await first).toBe("demo/blue.bin #1");
      expect(answers.length).toBeGreaterThan(20);
      expect(answers.filter((value) => value === "error")).toEqual([]);
      expect(follower.peek()?.value).toMatch(/^demo\/blue\.bin #\d+$/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives every renew run at once the new data", async () => {
    const f = fixture();
    f.publish("blue", "2026-12-01T03:00:00Z");
    const { follower } = make(f, async (_bucket, pointer) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return pointer.key ?? "";
    });
    expect((await follower.current()).value).toBe("demo/blue.bin");
    f.publish("green", "2026-12-02T03:00:00Z");
    const renewed = await Promise.all(Array.from({ length: 5 }, () => follower.renew()));
    expect(renewed.map((answer) => answer.value)).toEqual(Array.from({ length: 5 }, () => "demo/green.bin"));
  });

  it("starts another refresh in place of one, with data held, that never ended", async () => {
    const f = fixture();
    f.publish("blue", "2026-12-01T03:00:00Z");
    let started = 0;
    const { follower } = make(f, async (_bucket, pointer) => {
      started += 1;
      if (started === 2) await new Promise(() => undefined);
      return pointer.key ?? "";
    });
    follower.bind(f.bucket, { waitUntil: () => undefined });
    expect((await follower.current()).value).toBe("demo/blue.bin");
    f.publish("green", "2026-12-02T03:00:00Z");
    f.clock.at += 61_000;
    expect((await follower.current()).value).toBe("demo/blue.bin");
    await new Promise((resolve) => setTimeout(resolve, 0));
    f.clock.at += COLD_WAIT_MS - 1;
    expect((await follower.current()).value).toBe("demo/blue.bin");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toBe(2);
    f.publish("red", "2026-12-03T03:00:00Z");
    f.clock.at += 1;
    await follower.current();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([(await follower.current()).value, started]).toEqual(["demo/red.bin", 3]);
  });

  it("answers from the held data at once when the request has a context, and loads in its waitUntil", async () => {
    const f = fixture();
    f.publish("blue", "2026-12-01T03:00:00Z");
    const { follower } = make(f);
    const waiting: Promise<unknown>[] = [];
    const ctx = { waitUntil: (promise: Promise<unknown>) => void waiting.push(promise) };
    follower.bind(f.bucket, ctx);
    expect((await follower.current()).value).toBe("data blue");
    expect(waiting).toHaveLength(0);
    f.publish("green", "2026-12-02T03:00:00Z");
    f.clock.at += 61_000;
    expect((await follower.current()).value).toBe("data blue");
    expect(waiting).toHaveLength(1);
    // A second request meanwhile neither waits nor starts another.
    expect((await follower.current()).value).toBe("data blue");
    expect(waiting).toHaveLength(1);
    await Promise.all(waiting);
    expect((await follower.current()).value).toBe("data green");
  });

  it("refuses a pointer whose key is in another server's folder", async () => {
    const f = fixture();
    f.objects.set("demo/current.json", text(pointerText({ key: "demo/../x" })));
    const { follower } = make(f);
    await expect(follower.current()).rejects.toThrow(/key/);
    f.objects.set("demo/current.json", text(pointerText({ format: "demo/1", key: "demo2/blue.bin" })));
    await expect(follower.current()).rejects.toThrow(/key demo2\/blue.bin is not under demo\//);
  });

  it("keeps the old data after a failed load or a format it does not know, and says why", async () => {
    const f = fixture();
    f.publish("blue", "2026-12-01T03:00:00Z");
    const { follower } = make(f, async (bucket, pointer) => {
      if (pointer.key === "demo/green.bin") throw new Error("the object is truncated");
      return new TextDecoder().decode(await new Response((await bucket.get(pointer.key ?? ""))?.body).arrayBuffer());
    });
    await follower.current();
    f.publish("green", "2026-12-02T03:00:00Z");
    f.clock.at += 61_000;
    const failed = await follower.current();
    expect(failed.value).toBe("data blue");
    expect(failed.stale).toBe("the data is from 2026-12-01T03:00:00Z, and newer data could not be loaded: the object is truncated");
    // Not tried again within the ttl.
    const reads = f.reads.length;
    await follower.current();
    expect(f.reads.length).toBe(reads);
    f.publish("blue2", "2026-12-03T03:00:00Z", "demo/9");
    f.clock.at += 61_000;
    expect((await follower.current()).stale).toMatch(/format demo\/9, and this server reads demo\/1/);
    // A good pointer again clears it.
    f.publish("blue", "2026-12-04T03:00:00Z");
    f.clock.at += 61_000;
    const healed = await follower.current();
    expect(healed.value).toBe("data blue");
    expect(healed.stale).toBeUndefined();
  });

  it("throws a clear error while there has never been a value, and tries again at the next request", async () => {
    const f = fixture();
    const { follower } = make(f);
    await expect(follower.current()).rejects.toThrow(/demo: there is no data to answer with: demo\/current.json is not in the bucket/);
    expect(follower.peek()).toBeUndefined();
    f.publish("blue", "2026-12-01T03:00:00Z");
    expect((await follower.current()).value).toBe("data blue");
    const loose = followPointer<string>({ server: "demo", formats: ["demo/1"], load: async () => "" });
    await expect(loose.current()).rejects.toThrow(/never bound/);
  });
});

/** The `notes watch` command: its reader of the stream, its batches, its cursor file, and its loop against a stand-in for the server. */
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { makeBatcher } from "../src/cli/batch.js";
import { makeSseReader } from "../src/cli/sse.js";
import { clearCursor, cursorFileOf, markNeedsReread, readCursor, readSaved, stateDirOf, writeCursor } from "../src/cli/state.js";
import { eventsUrl, watch, type WatchEnv, type WatchOptions } from "../src/cli/watch.js";

describe("the stream reader", () => {
  it("reads events however the text is cut, and keeps the id, the event name and several data lines", () => {
    const text = ': hello\n\nretry: 3000\nid: 7\nevent: change\ndata: {"a":1}\n\nevent: ready\nid: 9\ndata: {"cursor":9}\n\n';
    for (const size of [1, 2, 3, 5, 11, 1000]) {
      const reader = makeSseReader();
      const got = [];
      for (let i = 0; i < text.length; i += size) got.push(...reader.push(text.slice(i, i + size)));
      expect(got, `cut every ${size}`).toEqual([
        { id: "7", event: "change", data: '{"a":1}' },
        { id: "9", event: "ready", data: '{"cursor":9}' },
      ]);
      expect(reader.lastId()).toBe("9");
    }
    expect(makeSseReader().push("data: a\r\ndata: b\r\n\r\n")).toEqual([{ id: undefined, event: "message", data: "a\nb" }]);
  });
});

describe("the batches", () => {
  const timers = () => ({ set: (run: () => void, ms: number) => setTimeout(run, ms), clear: (h: unknown) => clearTimeout(h as NodeJS.Timeout) });

  it("prints the first change at once and holds the rest of a window to print together when it ends", () => {
    vi.useFakeTimers();
    try {
      const out: number[][] = [];
      const b = makeBatcher<number>(30_000, (items) => out.push([...items]), timers());
      b.add([1]);
      expect(out).toEqual([[1]]);
      b.add([2]);
      b.add([3, 4]);
      vi.advanceTimersByTime(29_999);
      expect(out).toEqual([[1]]);
      vi.advanceTimersByTime(1);
      expect(out).toEqual([[1], [2, 3, 4]]);
      // The window that followed a batch is open again; a quiet one closes it and the next change goes out at once.
      b.add([5]);
      expect(out).toHaveLength(2);
      vi.advanceTimersByTime(30_000);
      expect(out).toEqual([[1], [2, 3, 4], [5]]);
      vi.advanceTimersByTime(30_000);
      b.add([6]);
      expect(out.at(-1)).toEqual([6]);
      b.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes what it holds on request, and prints everything at once with a window of 0", () => {
    vi.useFakeTimers();
    try {
      const out: number[][] = [];
      const b = makeBatcher<number>(10_000, (items) => out.push([...items]), timers());
      b.add([1]);
      b.add([2]);
      b.flush();
      expect(out).toEqual([[1], [2]]);
      const zero: number[][] = [];
      const z = makeBatcher<number>(0, (items) => zero.push([...items]), timers());
      z.add([1]);
      z.add([2]);
      expect(zero).toEqual([[1], [2]]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the cursor file", () => {
  it("lives under XDG_STATE_HOME/notes, or ~/.local/state/notes, one file for each server and topic", () => {
    expect(stateDirOf({ XDG_STATE_HOME: "/state" })).toBe("/state/notes");
    expect(stateDirOf({ HOME: "/home/a" })).toBe("/home/a/.local/state/notes");
    const a = cursorFileOf("/s", "https://one.example/mcp", "shared:notes/");
    expect(a).toMatch(/^\/s\/watch-[0-9a-f]{16}\.json$/);
    expect(cursorFileOf("/s", "https://one.example/mcp", "shared:notes/")).toBe(a);
    expect(cursorFileOf("/s", "https://two.example/mcp", "shared:notes/")).not.toBe(a);
    expect(cursorFileOf("/s", "https://one.example/mcp", "shared")).not.toBe(a);
  });

  it("is a different file for another token, and for --include-self, and holds no token", () => {
    const url = "https://one.example/mcp";
    const base = cursorFileOf("/s", url, "shared", { token: "token-a", includeSelf: false });
    expect(cursorFileOf("/s", url, "shared", { token: "token-a", includeSelf: false })).toBe(base);
    expect(cursorFileOf("/s", url, "shared", { token: "token-b", includeSelf: false })).not.toBe(base);
    expect(cursorFileOf("/s", url, "shared", { token: "token-a", includeSelf: true })).not.toBe(base);
    expect(base).not.toContain("token-a");
  });

  it("only moves forward, unless the person chose the start, and is flushed whole", async () => {
    const dir = await mkdtemp(join(tmpdir(), "notes-cursor-fwd-"));
    const file = cursorFileOf(dir, "u", "t");
    const note = { url: "u", topic: "t" };
    await writeCursor(file, 10, note);
    await writeCursor(file, 7, note);
    expect(await readCursor(file)).toBe(10);
    await writeCursor(file, 11, note);
    expect(await readCursor(file)).toBe(11);
    await writeCursor(file, 4, note, { force: true });
    expect(await readCursor(file)).toBe(4);
    expect((await import("node:fs/promises").then((fs) => fs.readdir(dir))).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps a needs-reread marker, which holds no cursor, until a cursor is written again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "notes-cursor-mark-"));
    const file = cursorFileOf(dir, "u", "t");
    await writeCursor(file, 3, { url: "u", topic: "t" });
    await markNeedsReread(file, { url: "u", topic: "t" });
    expect(await readSaved(file)).toEqual({ needsReread: true });
    expect(await readCursor(file)).toBeUndefined();
    await writeCursor(file, 1, { url: "u", topic: "t" });
    expect(await readSaved(file)).toEqual({ cursor: 1, needsReread: false });
  });

  it("keeps a cursor, reads none from a missing or damaged file, and clears it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "notes-cursor-"));
    const file = cursorFileOf(join(dir, "nested", "notes"), "u", "t");
    expect(await readCursor(file)).toBeUndefined();
    await writeCursor(file, 42, { url: "u", topic: "t" });
    expect(await readCursor(file)).toBe(42);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ cursor: 42, topic: "t", url: "u" });
    await clearCursor(file);
    expect(await readCursor(file)).toBeUndefined();
    await writeCursor(file, 1, { url: "u", topic: "t" });
    await import("node:fs/promises").then((fs) => fs.writeFile(file, "{not json"));
    expect(await readCursor(file)).toBeUndefined();
  });
});

describe("the address of the stream", () => {
  it("is /events below the MCP address, with the topic and the cursor as parameters", () => {
    expect(eventsUrl("https://n.example/mcp", "shared:notes/", false, undefined).href).toBe("https://n.example/mcp/events?topic=shared%3Anotes%2F");
    expect(eventsUrl("https://n.example/mcp/", "", true, "now").href).toBe("https://n.example/mcp/events?include_self=1&since=now");
  });
});

/** A stand-in server: each call to fetch gets the next scripted answer; a body is a list of text chunks. */
type Answer = { readonly status?: number; readonly chunks?: readonly string[]; readonly text?: string; readonly failWith?: string; readonly hold?: boolean };

const harness = async (answers: readonly Answer[], over: Partial<WatchOptions> = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "notes-watch-"));
  const out: string[] = [];
  const err: string[] = [];
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const abort = new AbortController();
  let n = 0;
  const env: WatchEnv = {
    fetch: (async (input: URL | string, init?: RequestInit) => {
      calls.push({ url: String(input), headers: init?.headers as Record<string, string> });
      const answer = answers[Math.min(n, answers.length - 1)]!;
      n += 1;
      if (answer.failWith !== undefined) throw new Error(answer.failWith);
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of answer.chunks ?? []) controller.enqueue(encoder.encode(chunk));
          if (answer.text !== undefined) controller.enqueue(encoder.encode(answer.text));
          if (answer.hold !== true) controller.close();
          init?.signal?.addEventListener("abort", () => {
            try {
              controller.error(new DOMException("aborted", "AbortError"));
            } catch {
              // already closed
            }
          });
        },
      });
      return new Response(body, { status: answer.status ?? 200 });
    }) as typeof fetch,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    timers: { set: (run, ms) => setTimeout(run, ms), clear: (h) => clearTimeout(h as NodeJS.Timeout) },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
    signal: abort.signal,
  };
  const cursorFile = join(dir, "cursor.json");
  const options: WatchOptions = { url: "https://n.example/mcp", token: "tok", topic: "shared:notes/", includeSelf: false, once: true, windowSeconds: 30, cursorFile, ...over };
  return { options, env, out, err, calls, abort, cursorFile };
};

const change = (seq: number, path = `n${seq}.md`): string =>
  `id: ${seq}\nevent: change\ndata: ${JSON.stringify({ seq, layer: "shared", path, from_path: null, version: 1, kind: "created", actor: "other", at: "2026-01-01T00:00:00.000Z" })}\n\n`;

describe("watching", () => {
  it("prints each change as one JSON line and, with --once, stops after the first batch with the cursor saved", async () => {
    const h = await harness([{ chunks: [": open\n\n", 'event: ready\nid: 4\ndata: {"cursor":4}\n\n', change(5) + change(6)], hold: true }]);
    expect(await watch(h.options, h.env)).toBe(0);
    expect(h.out.map((l) => (JSON.parse(l) as { seq: number }).seq)).toEqual([5, 6]);
    expect(await readCursor(h.cursorFile)).toBe(6);
    expect(h.calls[0]?.headers).toMatchObject({ authorization: "Bearer tok", accept: "text/event-stream" });
    expect(h.calls[0]?.url).toBe("https://n.example/mcp/events?topic=shared%3Anotes%2F");
  });

  it("starts from the cursor it saved, as Last-Event-ID, and from --since in its place", async () => {
    const saved = await harness([{ chunks: [change(8)], hold: true }]);
    await writeCursor(saved.cursorFile, 7, { url: saved.options.url, topic: saved.options.topic });
    await watch(saved.options, saved.env);
    expect(saved.calls[0]?.headers["last-event-id"]).toBe("7");
    expect(saved.calls[0]?.url).not.toContain("since");
    const given = await harness([{ chunks: [change(51)], hold: true }], { since: 50 });
    await writeCursor(given.cursorFile, 7, { url: given.options.url, topic: given.options.topic });
    await watch(given.options, given.env);
    expect(given.calls[0]?.headers["last-event-id"]).toBe("50");
    const now = await harness([{ chunks: [change(51)], hold: true }], { since: "now", includeSelf: true });
    await watch(now.options, now.env);
    expect(now.calls[0]?.url).toBe("https://n.example/mcp/events?topic=shared%3Anotes%2F&include_self=1&since=now");
    expect(now.calls[0]?.headers["last-event-id"]).toBeUndefined();
  });

  it("saves the cursor the stream names when there is none, so a restart before any change still resumes from there", async () => {
    const h = await harness([{ chunks: ['event: ready\nid: 12\ndata: {"cursor":12}\n\n'], hold: true }], { once: false });
    const done = watch(h.options, h.env);
    for (let i = 0; i < 100 && (await readCursor(h.cursorFile)) === undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await readCursor(h.cursorFile)).toBe(12);
    h.abort.abort();
    expect(await done).toBe(0);
    expect(h.out).toEqual([]);
  });

  it("prints the first change of a burst at once and the rest together when the window ends, and moves the cursor past what it printed", async () => {
    const h = await harness([{ chunks: [change(1)], hold: true }], { once: false, windowSeconds: 0.2 });
    const done = watch(h.options, h.env);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.out).toHaveLength(1);
    expect(await readCursor(h.cursorFile)).toBe(1);
    h.abort.abort();
    await done;
  });

  it("reconnects when the stream drops, from the last change it was sent", async () => {
    const h = await harness([{ chunks: [change(1)] }, { chunks: [change(2)], hold: true }], { once: false, windowSeconds: 0 });
    const done = watch(h.options, h.env);
    for (let i = 0; i < 200 && h.out.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    h.abort.abort();
    await done;
    expect(h.out.map((l) => (JSON.parse(l) as { seq: number }).seq)).toEqual([1, 2]);
    expect(h.calls[1]?.headers["last-event-id"]).toBe("1");
  });

  it("keeps trying when the server cannot be reached or answers with a server error", async () => {
    const h = await harness([{ failWith: "connect ECONNREFUSED" }, { status: 503, text: "later" }, { chunks: [change(3)], hold: true }]);
    expect(await watch(h.options, h.env)).toBe(0);
    expect(h.out).toHaveLength(1);
    expect(h.err.join("\n")).toMatch(/cannot reach the server/);
    expect(h.err.join("\n")).toMatch(/answered 503/);
  });

  it("answers a cursor that is gone with the server's error on stdout, keeps a needs-reread marker and exits 3; a rerun is refused until --since is given", async () => {
    const body = JSON.stringify({ error: { kind: "gone", message: "cursor 3 is older than the events kept", remedy: "read the layer again in full" } });
    const h = await harness([{ status: 410, text: `${body}\n` }]);
    await writeCursor(h.cursorFile, 3, { url: h.options.url, topic: h.options.topic });
    expect(await watch(h.options, h.env)).toBe(3);
    expect(JSON.parse(h.out[0] ?? "{}")).toMatchObject({ error: { kind: "gone" } });
    expect(await readSaved(h.cursorFile)).toEqual({ needsReread: true });
    // The rerun does not even ask the server: starting from the present would hide what was lost.
    const again = await harness([{ chunks: [change(9)], hold: true }]);
    await writeFile(again.cursorFile, await readFile(h.cursorFile, "utf8"));
    expect(await watch(again.options, again.env)).toBe(3);
    expect(again.err.join("\n")).toMatch(/--since now/);
    expect(again.out).toEqual([]);
    // Given a place to start, it goes on, and the marker is replaced by the cursor.
    const chosen = await harness([{ chunks: [change(9)], hold: true }], { since: "now" });
    await writeFile(chosen.cursorFile, await readFile(h.cursorFile, "utf8"));
    expect(await watch(chosen.options, chosen.env)).toBe(0);
    expect(await readSaved(chosen.cursorFile)).toEqual({ cursor: 9, needsReread: false });
  });

  it("stops with 2 for a token or a topic the server refuses", async () => {
    for (const status of [401, 403, 400]) {
      const h = await harness([{ status, text: '{"error":{"kind":"forbidden"}}' }]);
      expect(await watch(h.options, h.env)).toBe(2);
      expect(h.err.join("\n")).toContain(String(status));
      expect(h.out).toEqual([]);
    }
  });
});

/**
 * A notes server in memory, for the follower's tests: notes, the change feed with its sequence numbers, streams that
 * can be dropped, a cursor floor that makes an old cursor `gone`, and switches that make a call fail or wait.
 */
import type { Deps, EmbeddingModel } from "../src/app/ports.js";
import { accessDeps } from "./accessDeps.js";
import type { FeedMessage, NotePage, NotesFeed, NoteState } from "../src/app/follow/feed.js";
import type { FeedEvent } from "../src/domain/follow.js";
import { makeExtractor } from "../src/infra/extract.js";
import { makeSources } from "../src/infra/sources.js";
import { fakeEmbed, memoryStore } from "./memoryStore.js";

type Note = { content: string; archived: boolean; version: number; seq: number };

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const until = async (check: () => boolean | Promise<boolean>, ms = 4000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting for the condition");
    await sleep(5);
  }
};

export const sha256 = async (text: string): Promise<string> => (await import("node:crypto")).createHash("sha256").update(text, "utf8").digest("hex");

export const fakeNotesServer = () => {
  const notes = new Map<string, Note>();
  const events: FeedEvent[] = [];
  let seq = 0;
  const key = (layer: string, path: string) => `${layer}\u0000${path}`;
  const listeners = new Set<{ readonly layer: string; readonly push: (m: FeedMessage) => void; readonly end: () => void }>();
  const control = {
    /** A cursor below this is refused as gone. */
    floor: 0,
    failList: false as boolean,
    failGet: false as boolean,
    failOpen: false as boolean,
    pageSize: 500,
    /** When set, a listing waits for it. */
    listGate: undefined as Promise<void> | undefined,
    /** The cursors streams were opened with, and the notes read and listed. */
    opened: [] as (number | undefined)[],
    openedAt: [] as number[],
    gets: [] as string[],
    lists: 0,
  };

  const record = (layer: string, path: string, kind: FeedEvent["kind"], fromPath: string | null, version: number, at: Date): FeedEvent => {
    seq += 1;
    const event: FeedEvent = { seq, layer, path, from_path: fromPath, version, kind, actor: "writer", at: at.toISOString() };
    events.push(event);
    for (const l of listeners) if (l.layer === layer) l.push({ kind: "change", event });
    return event;
  };

  const server = {
    control,
    head: () => seq,
    put: (layer: string, path: string, content: string, at = new Date()) => {
      const current = notes.get(key(layer, path));
      const version = (current?.version ?? 0) + 1;
      const event = record(layer, path, current === undefined ? "created" : "updated", null, version, at);
      notes.set(key(layer, path), { content, archived: false, version, seq: event.seq });
      return event;
    },
    archive: (layer: string, path: string) => {
      const current = notes.get(key(layer, path));
      if (current === undefined) throw new Error("no such note");
      const event = record(layer, path, "archived", null, current.version + 1, new Date());
      notes.set(key(layer, path), { ...current, archived: true, version: current.version + 1, seq: event.seq });
    },
    rename: (layer: string, from: string, to: string) => {
      const current = notes.get(key(layer, from));
      if (current === undefined) throw new Error("no such note");
      notes.delete(key(layer, from));
      const event = record(layer, to, "renamed", from, 1, new Date());
      notes.set(key(layer, to), { content: current.content, archived: false, version: 1, seq: event.seq });
    },
    /** A write that sends no event, as a note changed while the feed was cut off would look to a client that missed it. */
    putQuietly: (layer: string, path: string, content: string) => {
      seq += 1;
      notes.set(key(layer, path), { content, archived: false, version: (notes.get(key(layer, path))?.version ?? 0) + 1, seq });
    },
    removeQuietly: (layer: string, path: string) => void notes.delete(key(layer, path)),
    /** Ends every open stream, as a dropped connection does. */
    drop: () => {
      for (const l of [...listeners]) l.end();
    },
    streams: () => listeners.size,
  };

  /** Writable, so a test can put a wrapper in front of one call. */
  const feed: { -readonly [K in keyof NotesFeed]: NotesFeed[K] } = {
    open: async (layer, since, signal) => {
      control.opened.push(since);
      control.openedAt.push(Date.now());
      if (control.failOpen) throw new Error("connection refused");
      if (since !== undefined && since < control.floor) return { gone: true };
      const queue: FeedMessage[] = [];
      let wake: (() => void) | undefined;
      let ended = false;
      const listener = {
        layer,
        push: (m: FeedMessage) => {
          queue.push(m);
          wake?.();
        },
        end: () => {
          ended = true;
          wake?.();
        },
      };
      const replay = since === undefined ? [] : events.filter((e) => e.layer === layer && e.seq > since);
      for (const event of replay) queue.push({ kind: "change", event });
      queue.push({ kind: "ready", cursor: seq });
      listeners.add(listener);
      signal.addEventListener("abort", listener.end, { once: true });
      async function* messages(): AsyncGenerator<FeedMessage> {
        try {
          for (;;) {
            const next = queue.shift();
            if (next !== undefined) yield next;
            else if (ended) return;
            else await new Promise<void>((resolve) => (wake = resolve));
          }
        } finally {
          listeners.delete(listener);
        }
      }
      return { gone: false, messages: messages() };
    },
    get: async (layer, path): Promise<NoteState> => {
      control.gets.push(`${layer}/${path}`);
      if (control.failGet) throw new Error("the notes server answered 503");
      const note = notes.get(key(layer, path));
      return note === undefined ? { found: false } : { found: true, archived: note.archived, content: note.content, sha256: await sha256(note.content), version: note.version, updatedAt: new Date(Date.UTC(2026, 0, 1) + note.seq * 1000).toISOString() };
    },
    list: async (layer, { prefix, since }): Promise<NotePage> => {
      control.lists += 1;
      if (control.failList) throw new Error("the notes server answered 503");
      const live = [...notes].filter(([k, n]) => k.startsWith(`${layer}\u0000${prefix}`) && !n.archived && n.seq > since).sort((a, b) => a[1].seq - b[1].seq);
      const page = live.slice(0, control.pageSize);
      const items = await Promise.all(page.map(async ([k, n]) => ({ path: k.slice(layer.length + 1), sha256: await sha256(n.content), version: n.version })));
      // The answer is read before the wait, as a slow server's would be: what it says is what the notes were when it was asked.
      await control.listGate;
      return { items, nextCursor: page.at(-1)?.[1].seq ?? since, hasMore: live.length > page.length };
    },
  };
  return { server, feed };
};

/** Deps for indexing notes into an in-memory store, with a word-bag embedder that can be made to fail. */
export const followDeps = (over: { readonly failEmbed?: (texts: readonly string[]) => boolean } = {}) => {
  const store = memoryStore();
  const model: EmbeddingModel = {
    name: "default",
    embedder: {
      info: async () => ({ model: "test/embed", revision: "r1" }),
      embed: async (texts) => {
        if (!(texts.length === 1 && texts[0] === "dimension") && over.failEmbed?.(texts) === true) throw new Error("the embedding service is down");
        return texts.map((t) => fakeEmbed(t));
      },
    },
    remote: {},
  };
  const deps: Deps = {
    ...accessDeps(),
    localOnly: new Set(),
    localOnlyInvalid: [],
    namedOnly: new Set(),
    namedOnlyInvalid: [],
    store,
    models: () => [model],
    providers: { cloudflare: { missing: async () => ["RAG_CLOUDFLARE_ACCOUNT_ID"] } },
    reranker: { info: async () => ({ model: "test/rerank" }), rerank: async () => [] },
    extractor: makeExtractor(),
    sources: makeSources([], { maxBytes: 1024 * 1024 }),
    settings: { language: "eng", embedBatch: 8, rerankBatch: 8, remoteConcurrency: 2 },
    now: () => new Date(),
  };
  return { deps, store };
};

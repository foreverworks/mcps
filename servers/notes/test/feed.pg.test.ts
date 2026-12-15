/**
 * The change feed against a real Postgres, and over HTTP: opt-in like store.pg.test.ts, skipped unless
 * NOTES_TEST_DATABASE_URL names a server (its role needs CREATEDB). Each run makes a database of its own and drops it.
 *
 *   docker run -d --rm -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:17
 *   NOTES_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:55432/postgres npm test -w @foreverworks/mcp-notes
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeSseReader, McpServer, requestContext, serve, StreamableHTTPClientTransport, testClient, type Served, type SseEvent } from "@foreverworks/mcp-kit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { Change, Deps } from "../src/app/ports.js";
import { archiveNote, putNote, renameNote } from "../src/app/usecases/notes.js";
import { changes } from "../src/app/usecases/changes.js";
import { importFiles } from "../src/app/usecases/sync.js";
import type { NotesConfig } from "../src/domain/config.js";
import { asAppError } from "../src/domain/errors.js";
import type { NoteEvent } from "../src/domain/events.js";
import { deriveNote } from "../src/domain/note.js";
import { readCursor } from "../src/cli/state.js";
import { watch, type WatchEnv, type WatchOptions } from "../src/cli/watch.js";
import { makeListener, makePool, poolConfigOf } from "../src/infra/database.js";
import { makeStore } from "../src/infra/store.js";
import { liveOf } from "../src/mcp/live.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";

declare module "vitest" {
  export interface ProvidedContext {
    notesTestDatabaseUrl: string;
  }
}

const adminUrl = inject("notesTestDatabaseUrl");

const CONFIG: NotesConfig = {
  layers: { shared: { links: "report", indexes: [] }, secret: { links: "report", indexes: [] } },
  clients: {
    alice: { shared: "write", secret: "write" },
    bob: { shared: "write" },
    carol: { shared: "read" },
    dave: { secret: "read" },
  },
  maxNoteBytes: 1024 * 1024,
  eventRetentionDays: 30,
};

const TOKENS: Readonly<Record<string, string>> = Object.fromEntries(Object.keys(CONFIG.clients).map((c) => [c, `token-${c}-0123456789abcdef`]));
const DAY = 86_400_000;

type Poll = { events: { path: string; layer: string }[]; next_cursor: number; has_more: boolean };
const poll = async (response: Response): Promise<Poll> => (await response.json()) as Poll;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(adminUrl === "")("the change feed on Postgres", () => {
  const database = `notes_feed_${randomBytes(6).toString("hex")}`;
  const url = (() => {
    if (adminUrl === "") return "";
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    return u.href;
  })();
  const env = { NOTES_DATABASE_URL: url };
  const pool = makePool(env);
  let clock = Date.now();
  const log: string[] = [];
  const store = makeStore(pool, { listen: makeListener(env), eventRetentionMs: async () => CONFIG.eventRetentionDays * DAY, now: () => new Date(clock), log: (line) => log.push(line) });
  // As in the server itself: the client of the request's token, and alice outside a request.
  const deps: Deps = { config: async () => CONFIG, store, client: () => requestContext.getStore()?.client ?? "alice", now: () => new Date(clock), caughtUp: async () => undefined };
  const by = (client: string): Deps => ({ ...deps, client: () => client });
  const sql = async <R extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<R[]> => (await (await pool()).query<R>(text, params)).rows;
  const refusal = async (promise: Promise<unknown>) => promise.then(() => undefined, (thrown: unknown) => asAppError(thrown));

  let served: Served;
  let base: string;

  beforeAll(async () => {
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`CREATE DATABASE ${database}`);
    } finally {
      await admin.end();
    }
    const dir = await mkdtemp(join(tmpdir(), "notes-feed-tokens-"));
    for (const [client, token] of Object.entries(TOKENS)) await writeFile(join(dir, `token-${client}`), token);
    served = await serve({
      name: "notes",
      version: "test",
      register: (server: McpServer) => registerAll(server, deps),
      policy: POLICY,
      live: liveOf(deps),
      env: { MCP_HTTP_PORT: "0", MCP_HTTP_TOKENS_DIR: dir },
      log: () => undefined,
    });
    base = `http://127.0.0.1:${served.port}/mcp`;
  }, 60_000);

  afterAll(async () => {
    await served?.close();
    await (await pool().catch(() => undefined))?.end();
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }, 60_000);

  const put = (client: string, path: string, content = "text", baseVersion = 0, layer = "shared") => putNote(by(client), { layer, path, content, baseVersion });
  const feedConnections = async (): Promise<number> => Number((await sql<{ n: string }>("SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = 'mcp-notes-feed' AND datname = current_database()"))[0]?.n ?? 0);

  /** An open stream: the events it has read, and a way to wait for the next ones. */
  const stream = async (client: string, query = "", headers: Record<string, string> = {}) => {
    const controller = new AbortController();
    const response = await fetch(`${base}/events${query}`, { headers: { authorization: `Bearer ${TOKENS[client]}`, accept: "text/event-stream", ...headers }, signal: controller.signal });
    const got: SseEvent[] = [];
    const reader = makeSseReader();
    if (response.ok && response.body !== null) {
      const decoder = new TextDecoder();
      void (async () => {
        try {
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) got.push(...reader.push(decoder.decode(chunk, { stream: true })));
        } catch {
          // closed by the test
        }
      })();
    }
    const changesSeen = (): NoteEvent[] => got.filter((e) => e.event === "change").map((e) => JSON.parse(e.data) as NoteEvent);
    const until = async (check: () => boolean, ms = 3000): Promise<void> => {
      const end = Date.now() + ms;
      while (!check() && Date.now() < end) await sleep(10);
    };
    return {
      status: response.status,
      response,
      got,
      changes: changesSeen,
      /** Resolves when the stream has said where it is (the replay is over). */
      ready: () => until(() => got.some((e) => e.event === "ready")),
      waitFor: (n: number) => until(() => changesSeen().length >= n),
      close: () => controller.abort(),
    };
  };

  it("makes its tables, and its events table and floor beside them, on first use", async () => {
    await store.get("shared", "none.md");
    const tables = await sql<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name");
    expect(tables.map((t) => t.table_name)).toEqual(["index_entries", "links", "note_event_floor", "note_events", "note_versions", "notes"]);
  });

  describe("what is written, and when", () => {
    it("writes an event with each change in the same transaction, metadata only", async () => {
      await put("alice", "tx/a.md", "the secret text of a note");
      await put("alice", "tx/a.md", "changed", 1);
      await renameNote(by("alice"), { layer: "shared", path: "tx/a.md", newPath: "tx/b.md", baseVersion: 2 });
      await archiveNote(by("alice"), { layer: "shared", path: "tx/b.md", baseVersion: 1 });
      const rows = await sql<{ kind: string; path: string; from_path: string | null; version: number; actor: string }>("SELECT kind, path, from_path, version, actor FROM note_events WHERE path LIKE 'tx/%' ORDER BY seq");
      expect(rows).toEqual([
        { kind: "created", path: "tx/a.md", from_path: null, version: 1, actor: "alice" },
        { kind: "updated", path: "tx/a.md", from_path: null, version: 2, actor: "alice" },
        { kind: "renamed", path: "tx/b.md", from_path: "tx/a.md", version: 1, actor: "alice" },
        { kind: "archived", path: "tx/b.md", from_path: null, version: 2, actor: "alice" },
      ]);
      const columns = await sql<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name = 'note_events' ORDER BY ordinal_position");
      expect(columns.map((c) => c.column_name)).toEqual(["seq", "layer", "path", "from_path", "version", "kind", "actor", "at"]);
    });

    it("leaves no event, and sends no notification, for a transaction that is rolled back", async () => {
      const before = await sql<{ n: string }>("SELECT count(*) AS n FROM note_events");
      const heard: NoteEvent[] = [];
      const stop = await store.watch((events) => heard.push(...events));
      const at = new Date(clock);
      const derived = deriveNote("rolled.md", "text");
      const change: Change = { layer: "shared", path: "rolled.md", content: "text", derived, version: 1, archived: false, op: "create", by: "alice", at, links: [], indexEntries: [], event: { kind: "created", fromPath: null } };
      await expect(
        store.transaction(async (tx) => {
          await tx.save(change);
          throw new Error("changed its mind");
        }),
      ).rejects.toThrow();
      await sleep(300);
      expect(await sql("SELECT count(*) AS n FROM note_events")).toEqual(before);
      expect(await store.get("shared", "rolled.md")).toBeUndefined();
      expect(heard).toEqual([]);
      stop();
    });

    it("writes nothing for a write that changes nothing, whatever the number of times it is repeated", async () => {
      await put("alice", "idem/a.md", "same");
      const files = Array.from({ length: 12 }, (_, i) => ({ path: `idem/f${i}.md`, content: `file ${i}` }));
      await importFiles(by("alice"), { layer: "shared", files });
      const count = async () => Number((await sql<{ n: string }>("SELECT count(*) AS n FROM note_events WHERE path LIKE 'idem/%'"))[0]?.n);
      expect(await count()).toBe(13);
      await put("alice", "idem/a.md", "same", 1);
      await importFiles(by("alice"), { layer: "shared", files });
      await importFiles(by("alice"), { layer: "shared", files, completePrefix: "idem/" });
      // The import with a complete prefix archived idem/a.md, which is not among its files, so archiving it again changes nothing more.
      await archiveNote(by("alice"), { layer: "shared", path: "idem/a.md", baseVersion: 2 });
      expect(await count()).toBe(14);
    });

    it("keeps the order of events the order changes became visible, with many writers at once", async () => {
      const head = (await changes(deps, { since: "now", includeSelf: true })).next_cursor;
      await Promise.all(Array.from({ length: 30 }, (_, i) => put(i % 2 === 0 ? "alice" : "bob", `race/${i}.md`, `n${i}`)));
      const seen: number[] = [];
      let since = head;
      for (;;) {
        const page = await changes(deps, { since, limit: 7, includeSelf: true });
        seen.push(...page.events.map((e) => e.seq));
        since = page.next_cursor;
        if (!page.has_more) break;
      }
      expect(seen).toHaveLength(30);
      expect([...seen].sort((a, b) => a - b)).toEqual(seen);
      expect(new Set(seen).size).toBe(30);
      // No gap: a cursor never skips an event that committed late.
      expect(seen.at(-1)! - seen[0]!).toBe(29);
    });
  });

  describe("the notification", () => {
    it("wakes every listener of the process on one connection, with the new events, and ends the connection with the last", async () => {
      expect(await feedConnections()).toBe(0);
      const a: NoteEvent[] = [];
      const b: NoteEvent[] = [];
      const stopA = await store.watch((events) => a.push(...events));
      const stopB = await store.watch((events) => b.push(...events));
      expect(await feedConnections()).toBe(1);
      await put("alice", "wake/a.md");
      const started = Date.now();
      while (a.length === 0 && Date.now() - started < 2000) await sleep(5);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(a.map((e) => e.path)).toEqual(["wake/a.md"]);
      expect(b.map((e) => e.path)).toEqual(["wake/a.md"]);
      stopA();
      expect(await feedConnections()).toBe(1);
      await put("alice", "wake/b.md");
      await sleep(200);
      expect(a).toHaveLength(1);
      expect(b.map((e) => e.path)).toEqual(["wake/a.md", "wake/b.md"]);
      stopB();
      await sleep(200);
      expect(await feedConnections()).toBe(0);
    });

    it("finds the events it missed when its connection is lost, and goes on", async () => {
      const heard: NoteEvent[] = [];
      const stop = await store.watch((events) => heard.push(...events));
      await sql("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'mcp-notes-feed' AND datname = current_database()");
      // A write while it is away, and one after it is back.
      await put("alice", "reconnect/during.md");
      const end = Date.now() + 8000;
      while (heard.length < 1 && Date.now() < end) await sleep(20);
      expect(heard.map((e) => e.path)).toContain("reconnect/during.md");
      await put("alice", "reconnect/after.md");
      while (heard.length < 2 && Date.now() < end) await sleep(20);
      expect(heard.map((e) => e.path)).toEqual(["reconnect/during.md", "reconnect/after.md"]);
      stop();
    }, 15_000);

    it("fails the first listener, and not the process, when there is no database to listen on", async () => {
      const dead = makeStore(pool, { listen: makeListener({ NOTES_DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none" }), log: () => undefined });
      expect(await refusal(dead.watch(() => undefined))).toMatchObject({ kind: "database" });
      const unset = makeStore(pool, { log: () => undefined });
      expect(await refusal(unset.watch(() => undefined))).toMatchObject({ kind: "config" });
    });
  });

  describe("retention", () => {
    it("removes the events older than the retention, remembers how far, and refuses a cursor from before it", async () => {
      await put("alice", "ret/old.md");
      const old = (await changes(deps, { since: "now", includeSelf: true })).next_cursor;
      await put("alice", "ret/newer.md");
      const cursor = (await changes(deps, { since: old - 1, includeSelf: true })).events[0]!.seq;
      expect(cursor).toBe(old);
      // Age the first of the two by 40 days, then prune: only it is older than the retention.
      await sql("UPDATE note_events SET at = at - interval '40 days' WHERE seq <= $1", [old]);
      const removed = await store.pruneEvents(new Date(clock - 30 * DAY));
      expect(removed).toBeGreaterThan(0);
      const gone = await refusal(changes(deps, { since: old - 1, includeSelf: true }));
      expect(gone).toMatchObject({ kind: "gone", oldest_kept: old });
      const floor = await sql<{ seq: string }>("SELECT seq FROM note_event_floor WHERE layer = 'shared'");
      expect(Number(floor[0]?.seq)).toBe(old);
      // The edge, a fresh start, and "now" are fine.
      expect((await changes(deps, { since: old, includeSelf: true })).events.length).toBeGreaterThan(0);
      expect((await changes(deps, { includeSelf: true })).events.length).toBeGreaterThan(0);
      expect(await changes(deps, { since: "now", includeSelf: true })).toMatchObject({ events: [] });
    });

    it("prunes by itself after a write once the events are past their retention, at most every ten minutes", async () => {
      await put("alice", "auto/a.md");
      const mark = (await changes(deps, { since: "now", includeSelf: true })).next_cursor;
      clock += 31 * DAY;
      await put("alice", "auto/b.md");
      await sleep(300);
      const kept = await sql<{ n: string }>("SELECT count(*) AS n FROM note_events WHERE seq <= $1", [mark]);
      expect(Number(kept[0]?.n)).toBe(0);
      expect(await refusal(changes(deps, { since: mark - 1, includeSelf: true }))).toMatchObject({ kind: "gone" });
      // The floor is in the database: another process asking after a restart says the same.
      const restarted: Deps = { ...deps, store: makeStore(pool, { now: () => new Date(clock) }) };
      expect(await refusal(changes(restarted, { since: mark - 1, includeSelf: true }))).toMatchObject({ kind: "gone" });
    });

    it("does not call a cursor of one layer gone because another layer lost events", async () => {
      await put("alice", "iso/x.md", "x", 0, "secret");
      const cursor = (await changes(deps, { topic: { layer: "secret" }, since: "now", includeSelf: true })).next_cursor;
      await put("alice", "iso/y.md", "y");
      clock += 31 * DAY;
      await put("alice", "iso/z.md", "z");
      await sleep(200);
      // Both layers' old events are pruned by now; the cursor of `secret` is at its newest, which is past what was removed there.
      expect((await changes(deps, { topic: { layer: "secret" }, since: cursor, includeSelf: true })).events).toEqual([]);
    });
  });

  describe("over HTTP", () => {
    it("delivers a put by one client to another's stream within a second, and not to the author's own", async () => {
      const bob = await stream("bob", "?topic=shared:http1/");
      const alice = await stream("alice", "?topic=shared:http1/");
      await bob.ready();
      await alice.ready();
      expect(bob.status).toBe(200);
      expect(bob.response.headers.get("content-type")).toMatch(/^text\/event-stream/);
      const sent = Date.now();
      await put("alice", "http1/a.md");
      await bob.waitFor(1);
      expect(Date.now() - sent).toBeLessThan(1000);
      expect(bob.changes()).toMatchObject([{ kind: "created", layer: "shared", path: "http1/a.md", actor: "alice", version: 1 }]);
      expect(bob.got.find((e) => e.event === "change")?.id).toBe(String(bob.changes()[0]!.seq));
      await sleep(300);
      expect(alice.changes()).toEqual([]);
      bob.close();
      alice.close();
    });

    it("gives a client its own changes when it asks for them", async () => {
      const own = await stream("alice", "?topic=shared:http2/&include_self=1");
      await own.ready();
      await put("alice", "http2/a.md");
      await own.waitFor(1);
      expect(own.changes().map((e) => e.path)).toEqual(["http2/a.md"]);
      own.close();
    });

    it("narrows a stream to a folder or a note, and a rename shows at both paths", async () => {
      const folder = await stream("bob", "?topic=shared:http3/old/");
      const note = await stream("bob", "?topic=shared:http3/new/a.md");
      const other = await stream("bob", "?topic=shared:http3/elsewhere/");
      await Promise.all([folder.ready(), note.ready(), other.ready()]);
      await put("alice", "http3/old/a.md");
      await renameNote(by("alice"), { layer: "shared", path: "http3/old/a.md", newPath: "http3/new/a.md", baseVersion: 1 });
      await folder.waitFor(2);
      await note.waitFor(1);
      expect(folder.changes().map((e) => [e.kind, e.path, e.fromPath ?? (e as unknown as { from_path: string | null }).from_path])).toEqual([["created", "http3/old/a.md", null], ["renamed", "http3/new/a.md", "http3/old/a.md"]]);
      expect(note.changes().map((e) => e.kind)).toEqual(["renamed"]);
      expect(other.changes()).toEqual([]);
      for (const s of [folder, note, other]) s.close();
    });

    it("resumes from Last-Event-ID: a client that was away during three writes receives exactly those three, in order", async () => {
      const first = await stream("bob", "?topic=shared:http4/");
      await first.ready();
      const cursor = first.got.find((e) => e.event === "ready")!.id!;
      first.close();
      await put("alice", "http4/1.md");
      await put("alice", "http4/2.md");
      await put("alice", "http4/3.md");
      const second = await stream("bob", "?topic=shared:http4/", { "last-event-id": cursor });
      await second.ready();
      expect(second.changes().map((e) => e.path)).toEqual(["http4/1.md", "http4/2.md", "http4/3.md"]);
      expect(second.changes().map((e) => e.seq)).toEqual([...second.changes().map((e) => e.seq)].sort((a, b) => a - b));
      // Live again after the replay, with nothing twice.
      await put("alice", "http4/4.md");
      await second.waitFor(4);
      expect(second.changes().map((e) => e.path)).toEqual(["http4/1.md", "http4/2.md", "http4/3.md", "http4/4.md"]);
      second.close();
    });

    it("starts a stream with no cursor at the present, and says the cursor to keep", async () => {
      await put("alice", "http5/before.md");
      const s = await stream("bob", "?topic=shared:http5/");
      await s.ready();
      expect(s.changes()).toEqual([]);
      const ready = s.got.find((e) => e.event === "ready")!;
      expect(JSON.parse(ready.data)).toEqual({ cursor: Number(ready.id) });
      expect(Number(ready.id)).toBeGreaterThan(0);
      s.close();
    });

    it("answers a cursor older than the events kept with 410 and the gone error, before any stream", async () => {
      await put("alice", "http6/a.md");
      const cursor = (await changes(deps, { since: "now", includeSelf: true })).next_cursor;
      await put("alice", "http6/b.md");
      await sql("UPDATE note_events SET at = at - interval '90 days' WHERE seq <= $1", [cursor]);
      await store.pruneEvents(new Date(clock - 30 * DAY));
      const headers = { authorization: `Bearer ${TOKENS["bob"]}` };
      const streamed = await fetch(`${base}/events?topic=shared`, { headers: { ...headers, accept: "text/event-stream", "last-event-id": String(cursor - 1) } });
      expect(streamed.status).toBe(410);
      expect(streamed.headers.get("content-type")).toMatch(/json/);
      expect((await streamed.json()) as { error: { kind: string; remedy: string } }).toMatchObject({ error: { kind: "gone", remedy: expect.stringMatching(/in full/) } });
      const polled = await fetch(`${base}/events?topic=shared&since=${cursor - 1}`, { headers });
      expect(polled.status).toBe(410);
      const ok = await fetch(`${base}/events?topic=shared&since=${cursor}&wait=0`, { headers });
      expect(ok.status).toBe(200);
    });

    it("never sends a client the events of a layer it may not read, on a stream, a poll or a subscription", async () => {
      const carol = await stream("carol");
      const dave = await stream("dave");
      const bob = await stream("bob");
      await Promise.all([carol.ready(), dave.ready(), bob.ready()]);
      await put("alice", "rights/in-shared.md", "s", 0, "shared");
      await put("alice", "rights/in-secret.md", "x", 0, "secret");
      await carol.waitFor(1);
      await dave.waitFor(1);
      await bob.waitFor(1);
      await sleep(300);
      expect(carol.changes().map((e) => `${e.layer}:${e.path}`)).toEqual(["shared:rights/in-shared.md"]);
      expect(dave.changes().map((e) => `${e.layer}:${e.path}`)).toEqual(["secret:rights/in-secret.md"]);
      expect(bob.changes().map((e) => `${e.layer}:${e.path}`)).toEqual(["shared:rights/in-shared.md"]);
      for (const s of [carol, dave, bob]) s.close();
      // A topic in a layer it may not read is refused, and says no more than get does.
      const refused = await fetch(`${base}/events?topic=secret`, { headers: { authorization: `Bearer ${TOKENS["carol"]}`, accept: "text/event-stream" } });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: { kind: "forbidden" } });
      const nowhere = await fetch(`${base}/events?topic=nowhere&wait=0`, { headers: { authorization: `Bearer ${TOKENS["carol"]}` } });
      expect(nowhere.status).toBe(403);
      // A cursor from the whole log gives carol only what she may read.
      const polled = (await (await fetch(`${base}/events?since=0&wait=0&limit=500`, { headers: { authorization: `Bearer ${TOKENS["carol"]}` } })).json()) as { events: { layer: string }[] };
      expect(polled.events.length).toBeGreaterThan(0);
      expect(new Set(polled.events.map((e) => e.layer))).toEqual(new Set(["shared"]));
    });

    it("answers a long poll on the first event, and with nothing at the timeout", async () => {
      const headers = { authorization: `Bearer ${TOKENS["bob"]}` };
      const empty = await poll(await fetch(`${base}/events?topic=shared:poll/&wait=1`, { headers }));
      expect(empty).toMatchObject({ events: [], has_more: false });
      // Nothing in this folder yet: the cursor is where the folder's history starts.
      expect(empty.next_cursor).toBe(0);
      const waiting = fetch(`${base}/events?topic=shared:poll/&since=${empty.next_cursor}&wait=20`, { headers }).then(poll);
      await sleep(200);
      const sent = Date.now();
      await put("alice", "poll/a.md");
      const answer = await waiting;
      expect(Date.now() - sent).toBeLessThan(1000);
      expect(answer.events.map((e) => e.path)).toEqual(["poll/a.md"]);
      expect(answer.next_cursor).toBeGreaterThan(empty.next_cursor);
      // Without a cursor a poll starts from the present: what came before it is not in the answer.
      const fresh = await poll(await fetch(`${base}/events?topic=shared:poll/&wait=0`, { headers }));
      expect(fresh.events).toEqual([]);
    });

    it("does not wake a long poll for the caller's own change", async () => {
      const headers = { authorization: `Bearer ${TOKENS["alice"]}` };
      const first = await poll(await fetch(`${base}/events?topic=shared:own/&wait=0`, { headers }));
      const waiting = fetch(`${base}/events?topic=shared:own/&since=${first.next_cursor}&wait=1`, { headers }).then(poll);
      await sleep(100);
      await put("alice", "own/a.md");
      const answer = await waiting;
      expect(answer.events).toEqual([]);
      // ...and the cursor has moved past it.
      expect(answer.next_cursor).toBeGreaterThan(first.next_cursor);
    });

    it("needs the same token as a tool call, and answers other methods and other paths as the MCP route does", async () => {
      expect((await fetch(`${base}/events`)).status).toBe(401);
      expect((await fetch(`${base}/events`, { headers: { authorization: "Bearer nope-nope-nope-nope" } })).status).toBe(401);
      expect((await fetch(`${base}/events`, { method: "POST", headers: { authorization: `Bearer ${TOKENS["bob"]}` }, body: "{}" })).status).toBe(405);
      expect((await fetch(`${base}/other`, { headers: { authorization: `Bearer ${TOKENS["bob"]}` } })).status).toBe(404);
      expect((await fetch(`${base}/events?since=abc`, { headers: { authorization: `Bearer ${TOKENS["bob"]}` } })).status).toBe(400);
      expect((await fetch(`${base}/events?topic=shared:a/../b/`, { headers: { authorization: `Bearer ${TOKENS["bob"]}` } })).status).toBe(400);
    });

    it("ends its streams when the server closes", async () => {
      const dir = await mkdtemp(join(tmpdir(), "notes-feed-close-"));
      await writeFile(join(dir, "token-bob"), TOKENS["bob"]!);
      const second = await serve({ name: "notes", version: "test", register: (server: McpServer) => registerAll(server, deps), policy: POLICY, live: liveOf(deps), env: { MCP_HTTP_PORT: "0", MCP_HTTP_TOKENS_DIR: dir }, log: () => undefined });
      const response = await fetch(`http://127.0.0.1:${second.port}/mcp/events?topic=shared`, { headers: { authorization: `Bearer ${TOKENS["bob"]}`, accept: "text/event-stream" } });
      const reader = response.body!.getReader();
      await reader.read();
      await second.close();
      await expect(reader.read().then((r) => r.done)).resolves.toBe(true);
      expect(await feedConnections()).toBe(0);
    });
  });

  describe("notes watch", () => {
    const run = async (client: string, over: Partial<WatchOptions> = {}, stopAfterMs?: number) => {
      const dir = await mkdtemp(join(tmpdir(), "notes-watch-e2e-"));
      const out: string[] = [];
      const abort = new AbortController();
      const env: WatchEnv = {
        fetch,
        out: (line) => out.push(line),
        err: () => undefined,
        timers: { set: (r, ms) => setTimeout(r, ms), clear: (h) => clearTimeout(h as NodeJS.Timeout) },
        sleep: (ms) => sleep(Math.min(ms, 20)),
        signal: abort.signal,
      };
      const options: WatchOptions = { url: base, token: TOKENS[client]!, topic: "shared:cli/", includeSelf: false, once: true, windowSeconds: 30, cursorFile: join(dir, "cursor.json"), ...over };
      if (stopAfterMs !== undefined) setTimeout(() => abort.abort(), stopAfterMs);
      const started = Date.now();
      const done = watch(options, env).then((code) => ({ code, ms: Date.now() - started }));
      return { out, done, options, abort };
    };

    it("wakes one client's --once within a second of another's put, and not the writer's own", async () => {
      const bob = await run("bob");
      const alice = await run("alice", {}, 1500);
      await sleep(300);
      await put("alice", "cli/a.md");
      const woke = await bob.done;
      expect(woke.code).toBe(0);
      expect(bob.out.map((l) => JSON.parse(l))).toMatchObject([{ kind: "created", path: "cli/a.md", actor: "alice", layer: "shared" }]);
      expect(woke.ms).toBeLessThan(1300);
      const quiet = await alice.done;
      expect(quiet.code).toBe(0);
      expect(alice.out).toEqual([]);
      expect(await readCursor(bob.options.cursorFile)).toBe((JSON.parse(bob.out[0]!) as { seq: number }).seq);
    });

    it("resumes from its cursor file: after a stop and three writes, the next run prints exactly those three", async () => {
      const first = await run("bob", { topic: "shared:cli2/" }, 400);
      await first.done;
      const cursor = await readCursor(first.options.cursorFile);
      expect(cursor).toBeGreaterThanOrEqual(0);
      await put("alice", "cli2/1.md");
      await put("alice", "cli2/2.md");
      await put("alice", "cli2/3.md");
      const second = await run("bob", { topic: "shared:cli2/", cursorFile: first.options.cursorFile });
      expect((await second.done).code).toBe(0);
      expect(second.out.map((l) => (JSON.parse(l) as { path: string }).path)).toEqual(["cli2/1.md", "cli2/2.md", "cli2/3.md"]);
    });

    it("includes the writer's own change with --include-self", async () => {
      const alice = await run("alice", { topic: "shared:cli3/", includeSelf: true });
      await sleep(300);
      await put("alice", "cli3/a.md");
      expect((await alice.done).code).toBe(0);
      expect(alice.out).toHaveLength(1);
    });

    it("ends with 3 on a cursor older than the events kept", async () => {
      await put("alice", "cli4/a.md");
      const cursor = (await changes(deps, { since: "now", includeSelf: true })).next_cursor;
      await sql("UPDATE note_events SET at = at - interval '90 days' WHERE seq <= $1", [cursor]);
      await store.pruneEvents(new Date(clock - 30 * DAY));
      const gone = await run("bob", { topic: "shared:cli4/", since: cursor - 1 });
      expect((await gone.done).code).toBe(3);
      expect(JSON.parse(gone.out[0]!)).toMatchObject({ error: { kind: "gone" } });
    });
  });

  describe("MCP resource subscriptions", () => {
    const connect = async (client: string) => {
      const mcp = testClient(client, "modern");
      const heard: string[] = [];
      mcp.setNotificationHandler("notifications/resources/updated", (n) => void heard.push(n.params.uri));
      await mcp.connect(new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers: { authorization: `Bearer ${TOKENS[client]}` } } }));
      return { mcp, heard };
    };
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 200 && !check(); i += 1) await sleep(10);
    };
    /** The feed starts with the first subscription: a change written before it listens is told to nobody. */
    const feedListening = async () => {
      // Its connection is open a moment before it listens, and the cursor is read right after, on the pool.
      const ready = async () =>
        (await sql("SELECT 1 FROM pg_stat_activity WHERE application_name = 'mcp-notes-feed' AND datname = current_database() AND state = 'idle' AND query LIKE 'LISTEN%'")).length;
      for (let i = 0; i < 100 && (await ready()) === 0; i += 1) await sleep(20);
      expect(await ready()).toBe(1);
      await sleep(100);
    };

    it("tells a subscriber of a note, a folder and a layer when something under it changes, and only of what it asked", async () => {
      const bob = await connect("bob");
      expect(bob.mcp.getServerCapabilities()?.resources?.subscribe).toBe(true);
      const sub = await bob.mcp.listen({ resourceSubscriptions: ["notes://shared/sub/a.md", "notes://shared/sub/", "notes://shared/other/"] });
      await feedListening();
      await put("alice", "sub/a.md");
      await put("alice", "sub/deep/b.md");
      await until(() => bob.heard.length >= 3);
      await sleep(150);
      expect(bob.heard.sort()).toEqual(["notes://shared/sub/", "notes://shared/sub/", "notes://shared/sub/a.md"]);
      await sub.close();
      await sleep(300);
      expect(await feedConnections()).toBe(0);
      await bob.mcp.close();
    });

    it("does not tell a client of a change in a layer it may not read, though it names the layer", async () => {
      const carol = await connect("carol");
      const dave = await connect("dave");
      const cs = await carol.mcp.listen({ resourceSubscriptions: ["notes://secret/", "notes://shared/"] });
      const ds = await dave.mcp.listen({ resourceSubscriptions: ["notes://secret/", "notes://shared/"] });
      await feedListening();
      await put("alice", "sub2/s.md", "x", 0, "secret");
      await until(() => dave.heard.length > 0);
      await put("alice", "sub2/t.md", "x", 0, "shared");
      await until(() => carol.heard.length > 0);
      await sleep(200);
      expect(dave.heard).toEqual(["notes://secret/"]);
      expect(carol.heard).toEqual(["notes://shared/"]);
      await cs.close();
      await ds.close();
      await carol.mcp.close();
      await dave.mcp.close();
    });

    it("reads a note as a resource, under the rights of get", async () => {
      await put("alice", "res/a.md", "# Hello\n");
      const bob = await connect("bob");
      const read = await bob.mcp.readResource({ uri: "notes://shared/res/a.md" });
      expect(read.contents[0]).toMatchObject({ uri: "notes://shared/res/a.md", text: "# Hello\n" });
      await expect(bob.mcp.readResource({ uri: "notes://secret/res/a.md" })).rejects.toThrow();
      await bob.mcp.close();
    });
  });

  it("keeps working when a tool call and a stream share the database's few connections", async () => {
    const streams = await Promise.all(Array.from({ length: 6 }, () => stream("bob", "?topic=shared:many/")));
    await Promise.all(streams.map((s) => s.ready()));
    await Promise.all(Array.from({ length: 10 }, (_, i) => put("alice", `many/${i}.md`)));
    await Promise.all(streams.map((s) => s.waitFor(10)));
    expect(streams.map((s) => s.changes().length)).toEqual([10, 10, 10, 10, 10, 10]);
    expect(await feedConnections()).toBe(1);
    streams.forEach((s) => s.close());
  });
});

describe.skipIf(adminUrl === "")("the change feed on a database that held notes before it existed", () => {
  const database = `notes_feed_old_${randomBytes(6).toString("hex")}`;
  const url = (() => {
    if (adminUrl === "") return "";
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    return u.href;
  })();
  const pool = makePool({ NOTES_DATABASE_URL: url });
  const store = makeStore(pool, { listen: makeListener({ NOTES_DATABASE_URL: url }), eventRetentionMs: async () => 30 * DAY });
  const deps: Deps = { config: async () => CONFIG, store, client: () => "alice", now: () => new Date(), caughtUp: async () => undefined };

  beforeAll(async () => {
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`CREATE DATABASE ${database}`);
    } finally {
      await admin.end();
    }
    // The notes of an older version: the same tables, written before any event was, and no events table at all.
    const first = makeStore(pool, {});
    await putNote({ ...deps, store: first }, { layer: "shared", path: "old/a.md", content: "a", baseVersion: 0 });
    await putNote({ ...deps, store: first }, { layer: "shared", path: "old/b.md", content: "b", baseVersion: 0 });
    const client = await (await pool()).connect();
    try {
      await client.query("DROP TABLE note_events, note_event_floor");
    } finally {
      client.release();
    }
  }, 60_000);

  afterAll(async () => {
    await (await pool().catch(() => undefined))?.end();
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }, 60_000);

  it("starts the feed empty, with no backfill: notes written earlier are read with list or export, and the feed follows from now", async () => {
    const before = await changes(deps, { since: "now", includeSelf: true });
    expect(before).toEqual({ events: [], next_cursor: 0, has_more: false });
    expect(await changes(deps, { includeSelf: true })).toEqual({ events: [], next_cursor: 0, has_more: false });
    // What was there is still there, for a consumer that lists first.
    const listed = await store.get("shared", "old/a.md");
    expect(listed?.content).toBe("a");
    await putNote(deps, { layer: "shared", path: "old/c.md", content: "c", baseVersion: 0 });
    await putNote(deps, { layer: "shared", path: "old/a.md", content: "a2", baseVersion: 1 });
    const after = await changes(deps, { since: before.next_cursor, includeSelf: true });
    expect(after.events.map((e) => [e.path, e.kind, e.version])).toEqual([
      ["old/c.md", "created", 1],
      ["old/a.md", "updated", 2],
    ]);
  });
});

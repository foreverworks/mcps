/**
 * The Postgres store against a real Postgres: opt-in, skipped unless NOTES_TEST_DATABASE_URL names a server to
 * test on. It makes a database of its own on that server (so the role needs CREATEDB), runs the checks in it and
 * drops it, leaving the server as it found it. No extension is needed.
 *
 *   docker run -d --rm --name notes-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:17
 *   NOTES_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:55432/postgres npm test -w @foreverworks/mcp-notes
 */
import { createHash, randomBytes } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { Deps } from "../src/app/ports.js";
import { indexEntries, makeCatchUp } from "../src/app/usecases/indexes.js";
import { archiveNote, getNote, listNotes, noteHistory, putNote, renameNote, searchNotes } from "../src/app/usecases/notes.js";
import { exportLayer, importFiles } from "../src/app/usecases/sync.js";
import type { NotesConfig } from "../src/domain/config.js";
import { asAppError } from "../src/domain/errors.js";
import { makePool, poolConfigOf } from "../src/infra/database.js";
import { makeStore } from "../src/infra/store.js";
import { sampleStore } from "./sample.js";

declare module "vitest" {
  export interface ProvidedContext {
    /** NOTES_TEST_DATABASE_URL as the shell had it; empty when unset (vitest.config.ts). */
    notesTestDatabaseUrl: string;
  }
}

const adminUrl = inject("notesTestDatabaseUrl");

const CONFIG: NotesConfig = {
  layers: { shared: { links: "report", indexes: [] }, strict: { links: "strict", indexes: [] }, wiki: { links: "report", indexes: ["index.md", "hubs/*.md"] } },
  clients: { laptop: { shared: "write", strict: "write", wiki: "write" }, indexer: { shared: "read", wiki: "read" } },
  maxNoteBytes: 4 * 1024 * 1024,
  eventRetentionDays: 30,
};

const sha = (text: string): string => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

const refusal = async (promise: Promise<unknown>) => promise.then(() => undefined, (thrown: unknown) => asAppError(thrown));

describe.skipIf(adminUrl === "")("the Postgres store", () => {
  const database = `notes_test_${randomBytes(6).toString("hex")}`;
  const url = (() => {
    if (adminUrl === "") return "";
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    return u.href;
  })();
  const pool = makePool({ NOTES_DATABASE_URL: url });
  const store = makeStore(pool);
  let tick = 0;
  const config = async (): Promise<NotesConfig> => CONFIG;
  const deps: Deps = { config, store, client: () => "laptop", now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)), caughtUp: makeCatchUp(config, store) };
  /** The same server started again, with this config: the catch-up runs afresh. */
  const restarted = (next: NotesConfig): Deps => ({ ...deps, config: async () => next, caughtUp: makeCatchUp(async () => next, store) });
  const as = (client: string): Deps => ({ ...deps, client: () => client });
  const sql = async <R extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<R[]> => (await (await pool()).query<R>(text, params)).rows;

  const SAMPLE = sampleStore(320);

  beforeAll(async () => {
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`CREATE DATABASE ${database}`);
    } finally {
      await admin.end();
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

  it("makes its tables on first use, and two processes starting together make them once", async () => {
    const fresh = [makeStore(pool), makeStore(pool), makeStore(pool)];
    await Promise.all(fresh.map((s) => s.get("shared", "none.md")));
    const tables = await sql<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name");
    expect(tables.map((t) => t.table_name)).toEqual(["index_entries", "links", "note_event_floor", "note_events", "note_versions", "notes"]);
    const extensions = await sql<{ extname: string }>("SELECT extname FROM pg_extension WHERE extname <> 'plpgsql'");
    expect(extensions).toEqual([]);
  });

  describe("a generated store of 300 notes and more", () => {
    it("is a sample of the shapes it claims", () => {
      expect(SAMPLE.length).toBeGreaterThanOrEqual(300);
      expect(new Set(SAMPLE.map((f) => f.path)).size).toBe(SAMPLE.length);
      expect(SAMPLE.filter((f) => !f.content.startsWith("---")).length).toBeGreaterThan(20);
      expect(SAMPLE.filter((f) => f.content.includes("\r\n")).length).toBeGreaterThan(20);
      expect(SAMPLE.filter((f) => !f.content.endsWith("\n")).length).toBeGreaterThan(20);
      expect(SAMPLE.some((f) => /[日😀]/u.test(f.content))).toBe(true);
    });

    it("imports every file as created", async () => {
      const out = await importFiles(deps, { layer: "shared", files: SAMPLE });
      expect(out).toMatchObject({ created: SAMPLE.length, updated: 0, unchanged: 0, archived: 0, refused: [] });
      // Links that name nothing are reported, not refused, in a layer set to report.
      expect(out.warnings.length).toBeGreaterThan(100);
    }, 120_000);

    it("exports them in pages, every file once, byte for byte with its source and the sha256 of its bytes", async () => {
      const byPath = new Map(SAMPLE.map((f) => [f.path, f.content]));
      const seen = new Map<string, string>();
      let since: number | undefined;
      let pages = 0;
      for (;;) {
        const page = await exportLayer(deps, { layer: "shared", limit: 37, ...(since === undefined ? {} : { since }) });
        pages += 1;
        for (const file of page.files) {
          expect(seen.has(file.path), `${file.path} came twice`).toBe(false);
          seen.set(file.path, file.content);
          expect(file.content).toBe(byPath.get(file.path));
          expect(file.sha256).toBe(sha(byPath.get(file.path) ?? ""));
          expect(file).toMatchObject({ version: 1, archived: false });
        }
        since = page.next_cursor;
        if (!page.has_more) break;
        expect(pages).toBeLessThan(100);
      }
      expect(seen.size).toBe(SAMPLE.length);
      expect(pages).toBe(Math.ceil(SAMPLE.length / 37));
    }, 60_000);

    it("re-imports what it exported as a no-op: all unchanged, no new versions, the same hashes", async () => {
      const versionsBefore = await sql<{ n: string }>("SELECT count(*) AS n FROM note_versions");
      const seqBefore = await sql<{ max: string }>("SELECT max(seq) AS max FROM notes");
      const exported: { path: string; content: string }[] = [];
      let since: number | undefined;
      for (;;) {
        const page = await exportLayer(deps, { layer: "shared", limit: 200, ...(since === undefined ? {} : { since }) });
        exported.push(...page.files.map(({ path, content }) => ({ path, content })));
        since = page.next_cursor;
        if (!page.has_more) break;
      }
      const out = await importFiles(deps, { layer: "shared", files: exported, completePrefix: "" });
      expect(out).toMatchObject({ created: 0, updated: 0, unchanged: SAMPLE.length, archived: 0, refused: [], warnings: [] });
      expect(await sql("SELECT count(*) AS n FROM note_versions")).toEqual(versionsBefore);
      expect(await sql("SELECT max(seq) AS max FROM notes")).toEqual(seqBefore);
      const stored = await sql<{ path: string; sha256: string; content: string }>("SELECT path, sha256, content FROM notes WHERE layer = 'shared'");
      const source = new Map(SAMPLE.map((f) => [f.path, f.content]));
      expect(stored).toHaveLength(SAMPLE.length);
      for (const row of stored) {
        expect(row.content).toBe(source.get(row.path));
        expect(row.sha256).toBe(sha(source.get(row.path) ?? ""));
      }
    }, 120_000);

    it("derives frontmatter, names, types and links from the text, and survives the broken ones", async () => {
      const rows = await sql<{ path: string; name: string | null; type: string | null; frontmatter: unknown }>("SELECT path, name, type, frontmatter FROM notes WHERE layer = 'shared'");
      const by = new Map(rows.map((r) => [r.path, r]));
      const at = (n: number): string => SAMPLE[n]?.path ?? "";
      expect(by.get(at(10))).toMatchObject({ name: "Topic 0010", type: "reference" });
      expect(by.get(at(11))).toMatchObject({ name: "Topic 0011", type: "feedback" });
      expect(by.get(at(12))).toMatchObject({ name: null, type: null, frontmatter: null });
      expect(by.get(at(13))).toMatchObject({ name: "Topic 0013", type: "user" });
      expect(by.get(at(16))).toMatchObject({ name: null, frontmatter: null });
      expect(by.get(at(18))?.name).toBe("Topic 0018 ăîșțâ 日本語 😀");
      const linked = await getNote(deps, { layer: "shared", path: at(3) });
      // Note 3 links by name to note 21, and by file name to note 44.
      expect(linked.links).toEqual([{ target: "Topic 0021", resolved: at(21) }, { target: "note-0044", resolved: at(44) }]);
      const dangling = await sql<{ n: string }>("SELECT count(*) AS n FROM links WHERE layer = 'shared' AND to_path IS NULL");
      expect(Number(dangling[0]?.n)).toBeGreaterThan(100);
    });

    it("finds notes by full text, in the layers a client reads, with a snippet, and finds the unicode ones", async () => {
      const hits = await searchNotes(deps, { query: "boiler heating", limit: 100 });
      expect(hits.hits).toHaveLength(100);
      expect((await searchNotes(deps, { query: "日本語", limit: 100 })).hits).toHaveLength(SAMPLE.filter((_, n) => n % 10 === 8).length);
      const phrase = await searchNotes(deps, { query: '"number 17"' });
      expect(phrase.hits.map((h) => h.path)).toEqual([SAMPLE[17]?.path]);
      expect(phrase.hits[0]?.snippet).toContain("[[");
      expect((await searchNotes(deps, { query: "Topic 0010" })).hits[0]?.path).toBe(SAMPLE[10]?.path);
      expect((await searchNotes(as("indexer"), { query: "boiler", limit: 5 })).hits).toHaveLength(5);
      expect((await searchNotes(as("stranger"), { query: "boiler" })).hits).toEqual([]);
      expect((await listNotes(deps, { type: "reference", limit: 500 })).items.length).toBe(SAMPLE.filter((_, n) => n % 10 === 0).length);
    });

    it("archives exactly the missing notes of a full sync of a prefix, and a second run archives none", async () => {
      const prefix = "area-3/";
      const inPrefix = SAMPLE.filter((f) => f.path.startsWith(prefix));
      const kept = inPrefix.filter((_, i) => i % 4 !== 0);
      const dropped = inPrefix.filter((_, i) => i % 4 === 0).map((f) => f.path).sort();
      expect(dropped.length).toBeGreaterThan(5);
      const out = await importFiles(deps, { layer: "shared", files: kept, completePrefix: prefix });
      expect(out).toMatchObject({ created: 0, updated: 0, unchanged: kept.length, archived: dropped.length, refused: [] });
      const archived = await sql<{ path: string }>("SELECT path FROM notes WHERE layer = 'shared' AND archived ORDER BY path");
      expect(archived.map((r) => r.path)).toEqual(dropped);
      expect((await sql<{ n: string }>("SELECT count(*) AS n FROM notes WHERE layer = 'shared' AND NOT archived"))[0]?.n).toBe(String(SAMPLE.length - dropped.length));
      expect(await importFiles(deps, { layer: "shared", files: kept, completePrefix: prefix })).toMatchObject({ unchanged: kept.length, archived: 0, updated: 0 });
      // The mirror sees them as archived, and the sync brings one back.
      const mirror = await exportLayer(deps, { layer: "shared", limit: 500 });
      expect(mirror.files.filter((f) => f.archived).map((f) => f.path).sort()).toEqual(dropped);
      const back = SAMPLE.find((f) => f.path === dropped[0]);
      expect(await importFiles(deps, { layer: "shared", files: back === undefined ? [] : [back] })).toMatchObject({ updated: 1 });
      expect((await getNote(deps, { layer: "shared", path: dropped[0] ?? "" })).archived).toBe(false);
    }, 120_000);

    it("pages a cursor over a layer that changes, so a mirror that keeps its cursor sees every change once", async () => {
      const first = await exportLayer(deps, { layer: "shared", limit: 500 });
      const cursor = first.next_cursor;
      const target = SAMPLE[100];
      expect(target).toBeDefined();
      const current = await getNote(deps, { layer: "shared", path: target?.path ?? "" });
      await putNote(deps, { layer: "shared", path: current.path, content: `${current.content}\nchanged\n`, baseVersion: current.version });
      await putNote(deps, { layer: "shared", path: "fresh/new.md", content: "new", baseVersion: 0 });
      const next = await exportLayer(deps, { layer: "shared", since: cursor });
      expect(next.files.map((f) => f.path)).toEqual([current.path, "fresh/new.md"]);
      expect(next.has_more).toBe(false);
      expect((await exportLayer(deps, { layer: "shared", since: next.next_cursor })).files).toEqual([]);
    });
  });

  describe("two writers at once", () => {
    it("lets exactly one of two concurrent puts from the same base win, and hands the other the current note", async () => {
      await putNote(deps, { layer: "shared", path: "race/a.md", content: "v1", baseVersion: 0 });
      const results = await Promise.all(
        ["from one", "from two"].map((content) => putNote(deps, { layer: "shared", path: "race/a.md", content, baseVersion: 1 }).then((r) => ({ ok: r }), (thrown: unknown) => ({ refused: asAppError(thrown) }))),
      );
      const won = results.filter((r) => "ok" in r);
      const lost = results.filter((r) => "refused" in r);
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      const refused = lost[0] && "refused" in lost[0] ? lost[0].refused : undefined;
      expect(refused).toMatchObject({ kind: "stale", current: { version: 2 } });
      const note = await getNote(deps, { layer: "shared", path: "race/a.md" });
      expect(note.version).toBe(2);
      expect(refused?.kind === "stale" ? refused.current.content : "").toBe(note.content);
      expect((await noteHistory(deps, { layer: "shared", path: "race/a.md" })).versions).toHaveLength(2);
    });

    it("lets one of many concurrent creates win, the rest refused as exists", async () => {
      const results = await Promise.all(
        [1, 2, 3, 4, 5, 6].map((n) => putNote(deps, { layer: "shared", path: "race/b.md", content: `writer ${n}`, baseVersion: 0 }).then(() => "ok", (thrown: unknown) => asAppError(thrown)?.kind)),
      );
      expect(results.filter((r) => r === "ok")).toHaveLength(1);
      expect(results.filter((r) => r === "exists")).toHaveLength(5);
    });

    it("lets one of a concurrent rename and archive from the same base win", async () => {
      await putNote(deps, { layer: "shared", path: "race/c.md", content: "c", baseVersion: 0 });
      const results = await Promise.all([
        renameNote(deps, { layer: "shared", path: "race/c.md", newPath: "race/c2.md", baseVersion: 1 }).then(() => "ok", (thrown: unknown) => asAppError(thrown)?.kind),
        archiveNote(deps, { layer: "shared", path: "race/c.md", baseVersion: 1 }).then(() => "ok", (thrown: unknown) => asAppError(thrown)?.kind),
      ]);
      expect([...results].sort()).toEqual(["ok", "stale"]);
    });

    it("refuses a rename as stale when an archive got there first", async () => {
      await putNote(deps, { layer: "shared", path: "race/d.md", content: "d", baseVersion: 0 });
      await archiveNote(deps, { layer: "shared", path: "race/d.md", baseVersion: 1 });
      const lost = await renameNote(deps, { layer: "shared", path: "race/d.md", newPath: "race/d2.md", baseVersion: 1 }).then(() => "ok", (thrown: unknown) => asAppError(thrown)?.kind);
      expect(lost).toBe("stale");
    });

    it("gives every change its own seq, in the order they became visible", async () => {
      await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((n) => putNote(deps, { layer: "shared", path: `race/many-${n}.md`, content: String(n), baseVersion: 0 })));
      const rows = await sql<{ seq: string; updated_at: Date }>("SELECT seq, updated_at FROM notes WHERE path LIKE 'race/many-%' ORDER BY seq");
      expect(new Set(rows.map((r) => r.seq)).size).toBe(8);
    });
  });

  describe("links in the database", () => {
    it("settles a link again when its target appears, is renamed or is archived, and keeps the unresolved ones", async () => {
      await putNote(deps, { layer: "shared", path: "links/hub.md", content: "[[Beacon]] and [[beacon-file]]", baseVersion: 0 });
      const hub = async () => (await getNote(deps, { layer: "shared", path: "links/hub.md" })).links;
      expect(await hub()).toEqual([{ target: "Beacon", resolved: null }, { target: "beacon-file", resolved: null }]);
      await putNote(deps, { layer: "shared", path: "links/beacon-file.md", content: "---\nname: Beacon\n---\nx", baseVersion: 0 });
      expect(await hub()).toEqual([{ target: "Beacon", resolved: "links/beacon-file.md" }, { target: "beacon-file", resolved: "links/beacon-file.md" }]);
      await renameNote(deps, { layer: "shared", path: "links/beacon-file.md", newPath: "links/moved/beacon-file.md", baseVersion: 1 });
      expect((await hub()).map((l) => l.resolved)).toEqual(["links/moved/beacon-file.md", "links/moved/beacon-file.md"]);
      await archiveNote(deps, { layer: "shared", path: "links/moved/beacon-file.md", baseVersion: 1 });
      expect((await hub()).map((l) => l.resolved)).toEqual([null, null]);
    });

    it("refuses in a strict layer a dangling link, and keeps nothing of the refused write", async () => {
      const refused = await refusal(putNote(deps, { layer: "strict", path: "s/a.md", content: "[[nope]]", baseVersion: 0 }));
      expect(refused).toMatchObject({ kind: "unresolved_links", unresolved_links: ["nope"] });
      expect(await sql("SELECT 1 FROM notes WHERE layer = 'strict'")).toEqual([]);
      expect(await sql("SELECT 1 FROM note_versions WHERE layer = 'strict'")).toEqual([]);
    });

    it("lets a strict layer rename a note whose links already dangled", async () => {
      await putNote(deps, { layer: "strict", path: "s/b.md", content: "b", baseVersion: 0 });
      await putNote(deps, { layer: "strict", path: "s/a.md", content: "[[b]]", baseVersion: 0 });
      await archiveNote(deps, { layer: "strict", path: "s/b.md", baseVersion: 1 });
      expect(await renameNote(deps, { layer: "strict", path: "s/a.md", newPath: "s/moved/a.md", baseVersion: 1 })).toMatchObject({ version: 1, unresolved_links: ["b"] });
    });
  });

  describe("what the database refuses", () => {
    it("refuses a note with a NUL character as input, without touching the database", async () => {
      expect(await refusal(putNote(deps, { layer: "shared", path: "nul.md", content: "a\u0000b", baseVersion: 0 }))).toMatchObject({ kind: "input" });
    });

    it("pages a long history by a byte budget: the newest versions that fit, then has_more", async () => {
      const text = (c: string): string => c.repeat(2_500_000);
      await putNote(deps, { layer: "shared", path: "hist/big.md", content: text("a"), baseVersion: 0 });
      await putNote(deps, { layer: "shared", path: "hist/big.md", content: text("b"), baseVersion: 1 });
      await putNote(deps, { layer: "shared", path: "hist/big.md", content: text("c"), baseVersion: 2 });
      const page = await noteHistory(deps, { layer: "shared", path: "hist/big.md" });
      expect(page.versions.map((v) => v.version)).toEqual([3, 2]);
      expect(page.has_more).toBe(true);
      expect((await noteHistory(deps, { layer: "shared", path: "hist/big.md", limit: 1 })).versions.map((v) => v.version)).toEqual([3]);
    });

    it("logs a new note over an archived path as a revive, and a put of the archived version as a restore", async () => {
      await putNote(deps, { layer: "shared", path: "hist/rev.md", content: "one", baseVersion: 0 });
      await archiveNote(deps, { layer: "shared", path: "hist/rev.md", baseVersion: 1 });
      await putNote(deps, { layer: "shared", path: "hist/rev.md", content: "two", baseVersion: 0 });
      await archiveNote(deps, { layer: "shared", path: "hist/rev.md", baseVersion: 3 });
      await putNote(deps, { layer: "shared", path: "hist/rev.md", content: "three", baseVersion: 4 });
      const { versions } = await noteHistory(deps, { layer: "shared", path: "hist/rev.md" });
      expect(versions.map((v) => v.op)).toEqual(["restore", "archive", "revive", "archive", "create"]);
    });

    it("keeps a note's history with every version's text, newest first", async () => {
      await putNote(deps, { layer: "shared", path: "hist/a.md", content: "one", baseVersion: 0 });
      await putNote(deps, { layer: "shared", path: "hist/a.md", content: "two", baseVersion: 1 });
      await archiveNote(deps, { layer: "shared", path: "hist/a.md", baseVersion: 2 });
      const { versions } = await noteHistory(deps, { layer: "shared", path: "hist/a.md" });
      expect(versions.map((v) => [v.version, v.content, v.archived, v.op, v.updatedBy])).toEqual([[3, "two", true, "archive", "laptop"], [2, "two", false, "update", "laptop"], [1, "one", false, "create", "laptop"]]);
      expect(versions[2]?.sha256).toBe(sha("one"));
    });
  });
  describe("index entries", () => {
    const rows = () => sql<{ index_path: string; section: string; position: number; title: string; target: string; href: string; hook: string | null }>("SELECT index_path, section, position, title, target, href, hook FROM index_entries WHERE layer = 'wiki' ORDER BY index_path COLLATE \"C\", position");
    const HUB = "---\nname: Hub\n---\n# Hub\n\n## Guides\n- [Install](../guides/install.md): how to install\n- [Run](../guides/run.md) - how to run\n\n## Reference\n- [Config](../guides/config.md)\n";

    it("are written with the note, replaced by its next version, and gone with an archive", async () => {
      await putNote(deps, { layer: "wiki", path: "hubs/main.md", content: HUB, baseVersion: 0 });
      await putNote(deps, { layer: "wiki", path: "guides/plain.md", content: HUB, baseVersion: 0 });
      expect(await rows()).toEqual([
        { index_path: "hubs/main.md", section: "Guides", position: 1, title: "Install", target: "guides/install.md", href: "../guides/install.md", hook: "how to install" },
        { index_path: "hubs/main.md", section: "Guides", position: 2, title: "Run", target: "guides/run.md", href: "../guides/run.md", hook: "how to run" },
        { index_path: "hubs/main.md", section: "Reference", position: 3, title: "Config", target: "guides/config.md", href: "../guides/config.md", hook: null },
      ]);
      await putNote(deps, { layer: "wiki", path: "hubs/main.md", content: "## Only\n- [One](one.md): a\n", baseVersion: 1 });
      expect(await rows()).toMatchObject([{ section: "Only", target: "hubs/one.md", position: 1 }]);
      await archiveNote(deps, { layer: "wiki", path: "hubs/main.md", baseVersion: 2 });
      expect(await rows()).toEqual([]);
      await putNote(deps, { layer: "wiki", path: "hubs/main.md", content: "- [Back](back.md)\n", baseVersion: 3 });
      expect(await rows()).toMatchObject([{ title: "Back", target: "hubs/back.md" }]);
    });

    it("move with a rename, and a renamed target is not rewritten", async () => {
      await renameNote(deps, { layer: "wiki", path: "hubs/main.md", newPath: "index.md", baseVersion: 4 });
      expect(await rows()).toMatchObject([{ index_path: "index.md", target: "back.md" }]);
      await putNote(deps, { layer: "wiki", path: "back.md", content: "x", baseVersion: 0 });
      await renameNote(deps, { layer: "wiki", path: "back.md", newPath: "moved.md", baseVersion: 1 });
      expect(await rows()).toMatchObject([{ index_path: "index.md", target: "back.md" }]);
    });

    it("answer the index tool: by index note, section and target, with a page limit, to a reader and not to a stranger", async () => {
      await importFiles(deps, {
        layer: "wiki",
        files: [
          { path: "hubs/a.md", content: "## S\n- [X](x.md)\n- [Y](y.md)\n" },
          { path: "hubs/B.md", content: "- [X again](../x.md)\n" },
          { path: "hubs/sub/c.md", content: "- [Not an index](z.md)\n" },
        ],
      });
      const all = await indexEntries(deps, { layer: "wiki" });
      expect(all.entries.map((e) => [e.index_path, e.title])).toEqual([["hubs/B.md", "X again"], ["hubs/a.md", "X"], ["hubs/a.md", "Y"], ["index.md", "Back"]]);
      expect(all).toMatchObject({ layer: "wiki", has_more: false });
      expect((await indexEntries(deps, { layer: "wiki", target: "x.md" })).entries.map((e) => e.index_path)).toEqual(["hubs/B.md"]);
      expect((await indexEntries(deps, { layer: "wiki", target: "hubs/x.md" })).entries.map((e) => e.title)).toEqual(["X"]);
      expect((await indexEntries(deps, { layer: "wiki", target: "nowhere.md" })).entries).toEqual([]);
      expect((await indexEntries(deps, { layer: "wiki", section: "S" })).entries.map((e) => e.title)).toEqual(["X", "Y"]);
      expect((await indexEntries(deps, { layer: "wiki", indexPath: "hubs/a.md", limit: 1 }))).toMatchObject({ has_more: true, entries: [{ title: "X" }] });
      const first = await indexEntries(deps, { layer: "wiki", limit: 2 });
      expect(first).toMatchObject({ has_more: true, next: { index_path: "hubs/a.md", position: 1 } });
      const second = await indexEntries(deps, { layer: "wiki", limit: 2, after: { indexPath: "hubs/a.md", position: 1 } });
      expect(second.entries.map((e) => [e.index_path, e.title])).toEqual([["hubs/a.md", "Y"], ["index.md", "Back"]]);
      expect(second).toMatchObject({ has_more: false, next: null });
      expect((await indexEntries(as("indexer"), { layer: "wiki", indexPath: "index.md" })).entries).toHaveLength(1);
      expect(await refusal(indexEntries(as("stranger"), { layer: "wiki" }))).toMatchObject({ kind: "forbidden" });
    });

    it("go with an import that archives their note, and a refused import leaves what was there", async () => {
      await importFiles(deps, { layer: "wiki", files: [{ path: "hubs/a.md", content: "## S\n- [X](x.md)\n- [Y](y.md)\n" }], completePrefix: "hubs/" });
      expect((await rows()).map((r) => r.index_path)).toEqual(["hubs/a.md", "hubs/a.md", "index.md"]);
      await importFiles(deps, { layer: "wiki", files: [], deleted: ["hubs/a.md"] });
      expect((await rows()).map((r) => r.index_path)).toEqual(["index.md"]);
      const failing = store.transaction(async (tx) => {
        await tx.setIndexEntries("wiki", "index.md", []);
        throw new Error("abandoned");
      });
      await expect(failing).rejects.toBeDefined();
      expect(await rows()).toHaveLength(1);
    });

    it("are rebuilt on the first read after the config named other index notes, from the notes as they are", async () => {
      await sql("DELETE FROM index_entries WHERE layer = 'wiki'");
      expect(await rows()).toEqual([]);
      expect((await indexEntries(restarted(CONFIG), { layer: "wiki" })).entries.map((e) => e.index_path)).toEqual(["index.md"]);
      await putNote(deps, { layer: "wiki", path: "elsewhere.md", content: "- [E](e.md)\n", baseVersion: 0 });
      const widened = restarted({ ...CONFIG, layers: { ...CONFIG.layers, wiki: { links: "report", indexes: ["index.md", "elsewhere.md"] } } });
      expect((await indexEntries(widened, { layer: "wiki" })).entries.map((e) => e.index_path)).toEqual(["elsewhere.md", "index.md"]);
      const narrowed = restarted({ ...CONFIG, layers: { ...CONFIG.layers, wiki: { links: "report", indexes: ["elsewhere.md"] } } });
      expect((await indexEntries(narrowed, { layer: "wiki" })).entries.map((e) => e.index_path)).toEqual(["elsewhere.md"]);
    });
  });

  describe("the migration of the earlier index_entries table", () => {
    const old = `notes_test_${randomBytes(6).toString("hex")}`;
    const oldUrl = (() => {
      if (adminUrl === "") return "";
      const u = new URL(adminUrl);
      u.pathname = `/${old}`;
      return u.href;
    })();

    it("adds the columns, drops a row it cannot place, keeps the table, and runs again without a change", async () => {
      const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
      try {
        await admin.query(`CREATE DATABASE ${old}`);
      } finally {
        await admin.end();
      }
      const oldPool = makePool({ NOTES_DATABASE_URL: oldUrl });
      try {
        const db = await oldPool();
        await db.query(`CREATE TABLE index_entries (id bigserial PRIMARY KEY, layer text NOT NULL, section text NOT NULL, position integer NOT NULL, title text NOT NULL, target text NOT NULL, hook text)`);
        await db.query("CREATE INDEX index_entries_layer_idx ON index_entries (layer, section, position)");
        await db.query("INSERT INTO index_entries (layer, section, position, title, target) VALUES ('a', 's', 1, 't', 'x.md')");
        for (let run = 0; run < 3; run += 1) {
          const migrated = makeStore(oldPool);
          // The row the old table held is gone on the first run; the one written after it survives the next runs.
          expect((await migrated.index({ layer: "a", indexPath: undefined, target: undefined, section: undefined, limit: 10, after: undefined })).entries).toHaveLength(run === 0 ? 0 : 1);
          const columns = await db.query<{ column_name: string; is_nullable: string }>("SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'index_entries' ORDER BY column_name");
          expect(columns.rows).toEqual([
            { column_name: "hook", is_nullable: "YES" },
            { column_name: "href", is_nullable: "NO" },
            { column_name: "id", is_nullable: "NO" },
            { column_name: "index_path", is_nullable: "NO" },
            { column_name: "layer", is_nullable: "NO" },
            { column_name: "line", is_nullable: "NO" },
            { column_name: "position", is_nullable: "NO" },
            { column_name: "section", is_nullable: "NO" },
            { column_name: "target", is_nullable: "NO" },
            { column_name: "title", is_nullable: "NO" },
          ]);
          if (run === 0) {
            await migrated.transaction((tx) => tx.setIndexEntries("a", "i.md", [{ section: "", position: 1, title: "T", target: "t.md", href: "t.md", hook: null, line: "- [T](t.md)" }]));
          }
        }
        expect((await makeStore(oldPool).index({ layer: "a", indexPath: undefined, target: undefined, section: undefined, limit: 10, after: undefined })).entries).toHaveLength(1);
        const indexes = await db.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE tablename = 'index_entries' ORDER BY indexname");
        expect(indexes.rows.map((r) => r.indexname)).toEqual(["index_entries_path_idx", "index_entries_pkey", "index_entries_target_idx"]);
      } finally {
        await (await oldPool().catch(() => undefined))?.end();
        const cleanup = new pg.Pool(poolConfigOf(adminUrl, undefined));
        try {
          await cleanup.query(`DROP DATABASE IF EXISTS ${old} WITH (FORCE)`);
        } finally {
          await cleanup.end();
        }
      }
    }, 60_000);
  });
});

/** Following a notes server: which notes belong where, what a burst of changes asks for, what a comparison does, and the configuration. */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { feedHost, parseFollowConfig } from "../src/app/follow/config.js";
import { makeKeyedLock, makeWindow, mapLimit } from "../src/app/follow/keyed.js";
import { asAppError } from "../src/domain/errors.js";
import { pathOfSource, planBatch, planReconcile, sourceFor, type FeedEvent, type Follow } from "../src/domain/follow.js";
import { kindOf } from "../src/domain/kinds.js";
import { followConfigFrom } from "../src/composition.js";
import { eventsUrl } from "../src/infra/notesFeed.js";
import { makeSources } from "../src/infra/sources.js";
import { sleep } from "./followHarness.js";

const follow = (over: Partial<Follow> = {}): Follow => ({ layer: "shared", prefix: "memory/", recursive: false, collection: "memory", ...over });

const event = (seq: number, path: string, over: Partial<FeedEvent> = {}): FeedEvent => ({
  seq,
  layer: "shared",
  path,
  from_path: null,
  version: 1,
  kind: "updated",
  actor: "writer",
  at: `2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`,
  ...over,
});

describe("which notes a follow covers, and under which source", () => {
  it("stores a note under its reference, notes:<layer>/<path>", () => {
    expect(sourceFor(follow(), "shared", "memory/a.md")).toBe("notes:shared/memory/a.md");
    expect(sourceFor(follow({ prefix: "", recursive: true }), "shared", "memory/a.md")).toBe("notes:shared/memory/a.md");
  });

  it("covers only its layer, its prefix and a format the server reads", () => {
    expect(sourceFor(follow(), "private", "memory/a.md")).toBeUndefined();
    expect(sourceFor(follow(), "shared", "other/a.md")).toBeUndefined();
    expect(sourceFor(follow(), "shared", "memory2/a.md")).toBeUndefined();
    expect(sourceFor(follow(), "shared", "memory/a.bin")).toBeUndefined();
    expect(sourceFor(follow(), "shared", "memory/")).toBeUndefined();
  });

  it("leaves the folders below to a recursive follow", () => {
    expect(sourceFor(follow({ recursive: false }), "shared", "memory/sub/a.md")).toBeUndefined();
    expect(sourceFor(follow({ recursive: true }), "shared", "memory/sub/deeper/a.md")).toBe("notes:shared/memory/sub/deeper/a.md");
    expect(sourceFor(follow({ recursive: false, prefix: "" }), "shared", "top.md")).toBe("notes:shared/top.md");
    expect(sourceFor(follow({ recursive: false, prefix: "" }), "shared", "sub/top.md")).toBeUndefined();
  });

  it("skips what a folder walk skips: a name that starts with a dot", () => {
    expect(sourceFor(follow({ recursive: true }), "shared", "memory/.hidden.md")).toBeUndefined();
    expect(sourceFor(follow({ recursive: true }), "shared", "memory/.git/a.md")).toBeUndefined();
  });

  it("gives back the note's path from its source, and nothing for a source the follow does not write", () => {
    const f = follow({ recursive: true });
    expect(pathOfSource(f, "notes:shared/memory/sub/a.md")).toBe("memory/sub/a.md");
    expect(pathOfSource(f, "notes:shared/other/a.md")).toBeUndefined();
    expect(pathOfSource(f, "notes:shared/memory.md")).toBeUndefined();
    expect(pathOfSource(f, "notes:private/memory/a.md")).toBeUndefined();
    expect(pathOfSource(f, "/data/notes/memory/a.md")).toBeUndefined();
    expect(pathOfSource(follow({ recursive: false }), "notes:shared/memory/sub/a.md")).toBeUndefined();
  });

  it("covers the files a folder walk would list, under the reference of each", async () => {
    const root = await mkdtemp(join(tmpdir(), "rag-follow-root-"));
    const paths = ["memory/a.md", "memory/b.md", "memory/sub/c.md", "memory/sub/deeper/d.md", "memory/.hidden.md", "memory/notes.bin", "memory/e.txt", "other/f.md"];
    for (const path of paths) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), "text");
    }
    const { realpath } = await import("node:fs/promises");
    const real = await realpath(root);
    for (const recursive of [true, false]) {
      const f = follow({ recursive });
      const sources = makeSources([real], { maxBytes: 1024 * 1024 });
      const listing = await sources.list(`${real}/memory`, { recursive, limit: 1000, readable: (name) => kindOf(name) !== undefined });
      const fromFeed = paths.map((p) => sourceFor(f, "shared", p)).filter((s): s is string => s !== undefined);
      expect([...fromFeed].sort(), `recursive ${recursive}`).toEqual(listing.files.map((file) => `notes:shared/${file.slice(real.length + 1)}`).sort());
    }
  });
});

describe("what a burst of changes asks for", () => {
  const follows = [follow(), follow({ collection: "other" })];

  it("asks once for a note changed many times, with the newest change's time, and keeps the cursor at the last event", () => {
    const planned = planBatch([follow()], [event(3, "memory/a.md"), event(4, "memory/b.md"), event(5, "memory/a.md"), event(6, "memory/a.md")]);
    expect(planned.work.map((w) => [w.path, w.seq, w.at])).toEqual([
      ["memory/b.md", 4, "2026-01-01T00:00:04.000Z"],
      ["memory/a.md", 6, "2026-01-01T00:00:06.000Z"],
    ]);
    expect(planned.last).toBe(6);
    expect(planned.merged).toBe(2);
  });

  it("does not depend on the order the events came in", () => {
    const events = [event(1, "memory/a.md"), event(2, "memory/a.md", { kind: "archived" }), event(3, "memory/b.md")];
    expect(planBatch([follow()], [...events].reverse())).toEqual(planBatch([follow()], events));
  });

  it("touches the old path of a rename as well as the new one", () => {
    const planned = planBatch([follow()], [event(1, "memory/new.md", { kind: "renamed", from_path: "memory/old.md" })]);
    expect(planned.work.map((w) => w.source).sort()).toEqual(["notes:shared/memory/new.md", "notes:shared/memory/old.md"]);
  });

  it("covers a rename out of the follow, and into it, by the one path it covers", () => {
    expect(planBatch([follow()], [event(1, "elsewhere/new.md", { kind: "renamed", from_path: "memory/old.md" })]).work.map((w) => w.source)).toEqual(["notes:shared/memory/old.md"]);
    expect(planBatch([follow()], [event(1, "memory/new.md", { kind: "renamed", from_path: "elsewhere/old.md" })]).work.map((w) => w.source)).toEqual(["notes:shared/memory/new.md"]);
  });

  it("ignores a note no follow covers, and still moves the cursor past it", () => {
    const planned = planBatch([follow()], [event(7, "elsewhere/a.md"), event(8, "memory/sub/b.md"), event(9, "memory/c.md", { layer: "private" })]);
    expect(planned.work).toEqual([]);
    expect(planned.ignored).toBe(3);
    expect(planned.last).toBe(9);
  });

  it("asks once for each follow that covers the note", () => {
    const planned = planBatch(follows, [event(1, "memory/a.md")]);
    expect(planned.work.map((w) => [w.follow, w.source])).toEqual([
      [0, "notes:shared/memory/a.md"],
      [1, "notes:shared/memory/a.md"],
    ]);
  });

  it("has no cursor to move for no events", () => {
    expect(planBatch([follow()], [])).toEqual({ work: [], last: undefined, ignored: 0, merged: 0 });
  });
});

describe("what a full comparison does", () => {
  const f = follow({ recursive: true });
  const WANTED = "v2 eng";
  const wanted = () => WANTED;
  const doc = (path: string, sha256: string, extraction = WANTED, version: string | undefined = "1") => ({ source: sourceFor(f, "shared", path) as string, sha256, extraction, version });

  it("indexes what is missing or differs, passes over what is the same, and removes what no note covers", () => {
    const plan = planReconcile(
      f,
      [
        { path: "memory/same.md", sha256: "a", version: 1 },
        { path: "memory/changed.md", sha256: "b2", version: 1 },
        { path: "memory/new.md", sha256: "c", version: 1 },
        { path: "other/outside.md", sha256: "x", version: 1 },
      ],
      [doc("memory/same.md", "a"), doc("memory/changed.md", "b1"), doc("memory/gone.md", "d")],
      true,
      wanted,
    );
    expect(plan.index.map((i) => i.path).sort()).toEqual(["memory/changed.md", "memory/new.md"]);
    expect(plan.unchanged).toBe(1);
    expect(plan.prune.map((p) => p.path)).toEqual(["memory/gone.md"]);
    expect(plan.refused).toBeUndefined();
  });

  it("never removes when the listing did not complete", () => {
    const plan = planReconcile(f, [{ path: "memory/a.md", sha256: "a", version: 1 }], [doc("memory/a.md", "a"), doc("memory/gone.md", "d")], false, wanted);
    expect(plan.prune).toEqual([]);
    expect(plan.refused).toMatch(/did not complete/u);
  });

  it("refuses to remove everything when the listing is empty and the collection holds documents", () => {
    const plan = planReconcile(f, [], [doc("memory/a.md", "a"), doc("memory/b.md", "b")], true, wanted);
    expect(plan.prune).toEqual([]);
    expect(plan.refused).toMatch(/lists no note.*2 documents/u);
  });

  it("is quiet for an empty listing and an empty collection", () => {
    expect(planReconcile(f, [], [], true, wanted)).toEqual({ index: [], unchanged: 0, confirmed: [], prune: [] });
  });

  it("leaves alone documents under the root that the follow would never write", () => {
    const flat = follow({ recursive: false });
    const plan = planReconcile(flat, [{ path: "memory/a.md", sha256: "a", version: 1 }], [{ source: "notes:shared/memory/a.md", sha256: "a", extraction: WANTED, version: "1" }, { source: "notes:shared/memory/sub/deep.md", sha256: "z", extraction: WANTED }, { source: "notes:shared/memory/.x.md", sha256: "z", extraction: WANTED }], true, wanted);
    expect(plan.prune).toEqual([]);
  });

  it("reads a note again when its version moved though its text is the same, and confirms the ones that are the same", () => {
    const plan = planReconcile(
      f,
      [{ path: "memory/a.md", sha256: "a", version: 2 }, { path: "memory/b.md", sha256: "b", version: 1 }, { path: "memory/c.md", sha256: "c", version: 1 }],
      [doc("memory/a.md", "a"), doc("memory/b.md", "b"), { ...doc("memory/c.md", "c"), version: undefined }],
      true,
      wanted,
    );
    // c was migrated: stored with no version, so its description is written by the indexing that follows.
    expect(plan.index.map((i) => i.path).sort()).toEqual(["memory/a.md", "memory/c.md"]);
    expect(plan.confirmed).toEqual(["notes:shared/memory/b.md"]);
    expect(plan.unchanged).toBe(1);
  });

  it("indexes a note again when it was read another way than indexing reads it now, though its text is the same", () => {
    const plan = planReconcile(f, [{ path: "memory/a.md", sha256: "a", version: 1 }, { path: "memory/b.md", sha256: "b", version: 1 }], [doc("memory/a.md", "a", "v1 eng"), doc("memory/b.md", "b")], true, wanted);
    expect(plan.index.map((i) => i.path)).toEqual(["memory/a.md"]);
    expect(plan.unchanged).toBe(1);
  });

  it("refuses to remove most of what is stored, when there are more than a handful", () => {
    const stored = Array.from({ length: 20 }, (_, i) => doc(`memory/n${i}.md`, "x"));
    const keep = stored.slice(0, 9).map((_, i) => ({ path: `memory/n${i}.md`, sha256: "x", version: 1 }));
    const plan = planReconcile(f, keep, stored, true, wanted);
    expect(plan.prune).toEqual([]);
    expect(plan.refused).toMatch(/11 of the 20 documents under notes:shared\/memory\/.*more than half/u);
    // Half or fewer goes, and so does any number up to a handful.
    expect(planReconcile(f, stored.slice(0, 10).map((_, i) => ({ path: `memory/n${i}.md`, sha256: "x", version: 1 })), stored, true, wanted).prune).toHaveLength(10);
    expect(planReconcile(f, [{ path: "memory/n0.md", sha256: "x", version: 1 }], stored.slice(0, 8), true, wanted).prune).toHaveLength(7);
  });

  it("indexes a note once however often the listing repeats it", () => {
    const plan = planReconcile(f, [{ path: "memory/a.md", sha256: "a", version: 1 }, { path: "memory/a.md", sha256: "a", version: 1 }], [], true, wanted);
    expect(plan.index).toHaveLength(1);
  });
});

describe("the configuration file", () => {
  const good = {
    url: "http://notes.example.com:8525/mcp/",
    token_file: "/run/secrets/notes-token",
    reconcile_minutes: 30,
    follows: [{ layer: "shared", prefix: "memory/", recursive: false, collection: "memory", source_root: "/data/notes/memory/", description: "Shared memory", embedding_provider: "local" }],
  };
  /** What a call that throws this server's failure says: its kind and variable. */
  const failure = (work: () => unknown): { kind?: string; variable?: string } | undefined => {
    try {
      work();
    } catch (thrown) {
      const e = asAppError(thrown);
      return e === undefined ? undefined : { kind: e.kind, ...("variable" in e ? { variable: e.variable } : {}) };
    }
    return undefined;
  };
  const refusal = (value: unknown): string => {
    try {
      parseFollowConfig(JSON.stringify(value));
    } catch (thrown) {
      return asAppError(thrown)?.message ?? String(thrown);
    }
    return "";
  };

  it("reads a good file, with the folder and the address tidied", () => {
    expect(parseFollowConfig(JSON.stringify(good))).toEqual({
      url: "http://notes.example.com:8525/mcp",
      tokenFile: "/run/secrets/notes-token",
      reconcileMinutes: 30,
      follows: [{ layer: "shared", prefix: "memory/", recursive: false, collection: "memory", sourceRootIgnored: "/data/notes/memory/", description: "Shared memory", embeddingProvider: "local" }],
    });
  });

  it("defaults the full pass to an hour, the prefix to the whole layer and recursive to what index_path does", () => {
    const config = parseFollowConfig(JSON.stringify({ url: good.url, token_file: good.token_file, follows: [{ layer: "shared", collection: "memory" }] }));
    expect(config.reconcileMinutes).toBe(60);
    expect(config.follows[0]).toEqual({ layer: "shared", prefix: "", recursive: true, collection: "memory" });
    // source_root is accepted for one release and nothing uses it; health names it.
    expect(parseFollowConfig(JSON.stringify({ url: good.url, token_file: good.token_file, follows: [{ layer: "shared", collection: "memory", source_root: "data/n" }] })).follows[0]?.sourceRootIgnored).toBe("data/n");
  });

  it("names what is wrong, and the variable", () => {
    expect(failure(() => parseFollowConfig("{nope"))).toEqual({ kind: "config", variable: "RAG_FOLLOW_FILE" });
    expect(refusal({ ...good, url: "notes.example.com" })).toMatch(/url "notes.example.com" is not a URL/u);
    expect(refusal({ ...good, url: "ftp://notes.example.com/mcp" })).toMatch(/not an http or https address/u);
    expect(refusal({ ...good, token_file: "" })).toMatch(/token_file/u);
    expect(refusal({ ...good, follows: [] })).toMatch(/at least one follow/u);
    expect(refusal({ ...good, extra: 1 })).toMatch(/extra/u);
    expect(refusal({ ...good, follows: [{ ...good.follows[0], prefix: "memory" }] })).toMatch(/follows.0.prefix.*ends in \//u);
    expect(refusal({ ...good, follows: [{ ...good.follows[0], prefix: "/memory/" }] })).toMatch(/follows.0.prefix/u);
    expect(refusal({ ...good, follows: [{ ...good.follows[0], layer: "a:b" }] })).toMatch(/follows.0.layer/u);
    expect(refusal({ ...good, follows: [{ ...good.follows[0], collection: "Memory!" }] })).toMatch(/follows.0.collection/u);
    expect(refusal({ ...good, follows: [{ ...good.follows[0], source_root: "" }] })).toMatch(/source_root/u);
    expect(refusal({ ...good, follows: [{ ...good.follows[0], embedding_provider: "elsewhere" }] })).toMatch(/embedding_provider/u);
    expect(refusal({ ...good, reconcile_minutes: 0 })).toMatch(/reconcile_minutes/u);
  });

  it("refuses two follows that would remove each other's documents", () => {
    const a = { layer: "shared", prefix: "a/", collection: "memory" };
    expect(refusal({ ...good, follows: [a, { ...a }] })).toMatch(/one inside the other/u);
    expect(refusal({ ...good, follows: [a, { ...a, prefix: "a/sub/" }] })).toMatch(/one inside the other/u);
    expect(refusal({ ...good, follows: [a, { ...a, prefix: "" }] })).toMatch(/one inside the other/u);
    expect(refusal({ ...good, follows: [a, { ...a, prefix: "b/" }] })).toBe("");
    expect(refusal({ ...good, follows: [a, { ...a, layer: "private" }] })).toBe("");
    expect(refusal({ ...good, follows: [a, { ...a, collection: "elsewhere" }] })).toBe("");
  });

  it("is read from the file RAG_FOLLOW_FILE names, and the notes server's host must be reachable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rag-follow-config-"));
    const file = join(dir, "follow.json");
    await writeFile(file, JSON.stringify(good));
    expect(followConfigFrom({})).toBeUndefined();
    expect(followConfigFrom({ RAG_FOLLOW_FILE: file })?.follows).toHaveLength(1);
    expect(feedHost({ url: "http://notes.example.com:8525/mcp" })).toBe("notes.example.com");
    expect(failure(() => followConfigFrom({ RAG_FOLLOW_FILE: join(dir, "missing.json") }))).toEqual({ kind: "config", variable: "RAG_FOLLOW_FILE" });
    expect(failure(() => followConfigFrom({ RAG_FOLLOW_FILE: file, MCP_EGRESS_ALLOW: "api.example.com" }))).toEqual({ kind: "config", variable: "MCP_EGRESS_ALLOW" });
    expect(followConfigFrom({ RAG_FOLLOW_FILE: file, MCP_EGRESS_ALLOW: "api.example.com,notes.example.com" })).toBeDefined();
    await writeFile(file, "{}");
    expect(failure(() => followConfigFrom({ RAG_FOLLOW_FILE: file }))?.kind).toBe("config");
  });
});

describe("the feed's address", () => {
  it("asks for the layer's changes, the token's own included, as the server leaves those out otherwise", () => {
    const url = eventsUrl("http://notes.example.com:8525/mcp/", "shared");
    expect(url.origin + url.pathname).toBe("http://notes.example.com:8525/mcp/events");
    expect(Object.fromEntries(url.searchParams)).toEqual({ topic: "shared", include_self: "1" });
  });
});

describe("one source at a time", () => {
  it("never overlaps work on one key, keeps its order, and does not make other keys wait", async () => {
    const lock = makeKeyedLock();
    const log: string[] = [];
    let running = 0;
    let most = 0;
    const work = (name: string, ms: number, fail = false) => async () => {
      running += 1;
      most = Math.max(most, running);
      log.push(`start ${name}`);
      await sleep(ms);
      log.push(`end ${name}`);
      running -= 1;
      if (fail) throw new Error(name);
      return name;
    };
    const same = [lock.run("a", work("a1", 20, true)), lock.run("a", work("a2", 5)), lock.run("a", work("a3", 1))];
    const other = lock.run("b", work("b1", 1));
    await expect(same[0]).rejects.toThrow("a1");
    expect(await Promise.all([same[1], same[2], other])).toEqual(["a2", "a3", "b1"]);
    expect(log.filter((l) => / a\d/u.test(l))).toEqual(["start a1", "end a1", "start a2", "end a2", "start a3", "end a3"]);
    expect(log.indexOf("end b1")).toBeLessThan(log.indexOf("end a1"));
  });

  it("maps with a limit, in place", async () => {
    let running = 0;
    let most = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      running += 1;
      most = Math.max(most, running);
      await sleep(3);
      running -= 1;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10, 12]);
    expect(most).toBe(2);
  });
});

describe("the window", () => {
  it("hands over everything that arrived within it, once, and opens another for what comes later", () => {
    vi.useFakeTimers();
    try {
      const batches: number[][] = [];
      const window = makeWindow<number>(500, (items) => batches.push([...items]));
      window.add(1);
      vi.advanceTimersByTime(300);
      window.add(2);
      window.add(3);
      vi.advanceTimersByTime(199);
      expect(batches).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(batches).toEqual([[1, 2, 3]]);
      window.add(4);
      window.flush();
      expect(batches).toEqual([[1, 2, 3], [4]]);
      window.add(5);
      window.stop();
      vi.advanceTimersByTime(1000);
      expect(batches).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

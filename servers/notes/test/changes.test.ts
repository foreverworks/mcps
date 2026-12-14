/**
 * The change feed as a client sees it through the tools, over the in-memory store: what each write records, who may
 * read it, and the cursor. The SQL, the notification and the HTTP route are held to the same answers by feed.pg.test.ts.
 */
import { checkPolicy, connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";
import { describe, expect, it } from "vitest";

import type { Deps } from "../src/app/ports.js";
import { eventOf } from "../src/app/usecases/save.js";
import type { NotesConfig } from "../src/domain/config.js";
import { eventMatches, noteUri, folderUri, parseNoteUri, parseTopic, topicText, updatedUris } from "../src/domain/events.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { memoryStore } from "./memoryStore.js";

const CONFIG: NotesConfig = {
  layers: { shared: { links: "report", indexes: [] }, "box-a": { links: "report", indexes: [] }, "box-b": { links: "report", indexes: [] } },
  clients: {
    laptop: { shared: "write", "box-a": "write" },
    phone: { shared: "write", "box-b": "write" },
    indexer: { shared: "read" },
    // Reads one layer and writes none of the others.
    auditor: { "box-a": "read" },
  },
  maxNoteBytes: 1000,
  eventRetentionDays: 30,
};

const connected = async () => {
  const store = memoryStore();
  let client = "laptop";
  let tick = 0;
  const deps: Deps = { config: async () => CONFIG, store, client: () => client, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)), caughtUp: async () => undefined };
  const server = new McpServer({ name: "notes", version: "test" });
  registerAll(guard(server, { service: "notes", policy: POLICY, log: () => undefined }), deps);
  const mcp = await connectInMemory(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = (await mcp.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(result.content[0]?.text ?? "{}");
  };
  return { call, as: (name: string) => void (client = name), store, deps };
};

const put = (path: string, content: string, base = 0, layer = "shared") => ({ layer, path, content, base_version: base });
const summary = (e: { kind: string; layer: string; path: string; from_path: string | null; version: number; actor: string }) => [e.kind, e.layer, e.path, e.from_path, e.version, e.actor];

describe("what a write records", () => {
  it("records a created, an updated and an archived note, with the version, the client and the time, and no text", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "one secret text"));
    await s.call("put", put("a.md", "two", 1));
    await s.call("archive", { layer: "shared", path: "a.md", base_version: 2 });
    const { events, next_cursor, has_more } = await s.call("changes");
    expect(events.map(summary)).toEqual([
      ["created", "shared", "a.md", null, 1, "laptop"],
      ["updated", "shared", "a.md", null, 2, "laptop"],
      ["archived", "shared", "a.md", null, 3, "laptop"],
    ]);
    expect(events.map((e: { seq: number }) => e.seq)).toEqual([1, 2, 3]);
    expect(events[0].at).toBe("2026-01-01T00:00:00.000Z");
    expect(JSON.stringify(events)).not.toContain("secret");
    expect(Object.keys(events[0]).sort()).toEqual(["actor", "at", "from_path", "kind", "layer", "path", "seq", "version"]);
    expect(next_cursor).toBe(3);
    expect(has_more).toBe(false);
  });

  it("records a note brought back from the archive, and a new note over an archived path, as created", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "one"));
    await s.call("archive", { layer: "shared", path: "a.md", base_version: 1 });
    await s.call("put", put("a.md", "again", 0));
    await s.call("archive", { layer: "shared", path: "a.md", base_version: 3 });
    await s.call("put", put("a.md", "again", 4));
    expect((await s.call("changes")).events.map((e: { kind: string }) => e.kind)).toEqual(["created", "archived", "created", "archived", "created"]);
  });

  it("records a rename as one event at the new path that names the path it left", async () => {
    const s = await connected();
    await s.call("put", put("old/a.md", "text"));
    await s.call("rename", { layer: "shared", path: "old/a.md", new_path: "new/a.md", base_version: 1 });
    const { events } = await s.call("changes");
    expect(events.map(summary)).toEqual([
      ["created", "shared", "old/a.md", null, 1, "laptop"],
      ["renamed", "shared", "new/a.md", "old/a.md", 1, "laptop"],
    ]);
  });

  it("records nothing for a write that changes nothing, so repeating it is harmless", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "same"));
    await s.call("put", put("a.md", "same", 1));
    await s.call("archive", { layer: "shared", path: "a.md", base_version: 1 });
    await s.call("archive", { layer: "shared", path: "a.md", base_version: 2 });
    const files = [{ path: "b.md", content: "b" }];
    await s.call("import", { layer: "shared", files });
    await s.call("import", { layer: "shared", files, complete_prefix: "" });
    await s.call("import", { layer: "shared", files, complete_prefix: "" });
    expect((await s.call("changes")).events.map((e: { kind: string; path: string }) => `${e.kind} ${e.path}`)).toEqual(["created a.md", "archived a.md", "created b.md"]);
  });

  it("records the archive an import makes, and leaves none for a write that was refused", async () => {
    const s = await connected();
    await s.call("import", { layer: "shared", files: [{ path: "a.md", content: "a" }, { path: "b.md", content: "b" }] });
    await s.call("import", { layer: "shared", files: [{ path: "a.md", content: "a2" }], complete_prefix: "" });
    expect((await s.call("put", put("c.md", "x", 5))).error.kind).toBe("not_found");
    expect((await s.call("put", put("a.md", "x", 9))).error.kind).toBe("stale");
    expect((await s.call("put", put("big.md", "x".repeat(2000)))).error.kind).toBe("too_large");
    expect((await s.call("changes")).events.map((e: { kind: string; path: string }) => `${e.kind} ${e.path}`)).toEqual(["created a.md", "created b.md", "updated a.md", "archived b.md"]);
  });

  it("leaves no event when the transaction fails after the first of its two writes", async () => {
    const s = await connected();
    await s.call("put", put("old.md", "x"));
    await s.call("put", put("new.md", "y"));
    // A rename onto a live note is refused before it writes; an event of the first half would be a lie.
    expect((await s.call("rename", { layer: "shared", path: "old.md", new_path: "new.md", base_version: 1 })).error.kind).toBe("exists");
    expect((await s.call("changes")).events).toHaveLength(2);
  });
});

describe("the cursor", () => {
  const writeThree = async () => {
    const s = await connected();
    for (const n of ["a", "b", "c"]) await s.call("put", put(`${n}.md`, n));
    return s;
  };

  it("returns the events after a cursor, in order, and the cursor to continue from", async () => {
    const s = await writeThree();
    const first = await s.call("changes", { limit: 2 });
    expect(first.events.map((e: { path: string }) => e.path)).toEqual(["a.md", "b.md"]);
    expect(first).toMatchObject({ next_cursor: 2, has_more: true });
    const rest = await s.call("changes", { since: first.next_cursor });
    expect(rest.events.map((e: { path: string }) => e.path)).toEqual(["c.md"]);
    expect(rest).toMatchObject({ next_cursor: 3, has_more: false });
    const none = await s.call("changes", { since: rest.next_cursor });
    expect(none).toEqual({ events: [], next_cursor: 3, has_more: false });
  });

  it('starts from the present with "now": no events, and the cursor after the last one', async () => {
    const s = await writeThree();
    expect(await s.call("changes", { since: "now" })).toEqual({ events: [], next_cursor: 3, has_more: false });
    await s.call("put", put("d.md", "d"));
    expect((await s.call("changes", { since: 3 })).events.map((e: { path: string }) => e.path)).toEqual(["d.md"]);
  });

  it("delivers exactly the events written while a client was away, when it asks again from its cursor", async () => {
    const s = await writeThree();
    const { next_cursor } = await s.call("changes");
    for (const n of ["x", "y", "z"]) await s.call("put", put(`${n}.md`, n));
    const { events } = await s.call("changes", { since: next_cursor });
    expect(events.map((e: { path: string; seq: number }) => [e.path, e.seq])).toEqual([["x.md", 4], ["y.md", 5], ["z.md", 6]]);
  });

  it("moves a caught-up cursor past the changes it does not show, so they are not looked at again", async () => {
    const s = await writeThree();
    s.as("phone");
    await s.call("put", put("p.md", "p", 0, "box-b"));
    s.as("laptop");
    // The laptop cannot read box-b, and its own writes are left out: nothing to show, and the cursor is where the shown history ends.
    const answer = await s.call("changes", { since: 3, include_self: false });
    expect(answer).toEqual({ events: [], next_cursor: 3, has_more: false });
    const own = await s.call("changes", { include_self: false });
    expect(own.events).toEqual([]);
    expect(own.next_cursor).toBe(3);
  });

  it("tells a cursor that retention has gone past that it is gone, and leaves a cursor at the edge and a fresh start alone", async () => {
    const s = await writeThree();
    await s.store.pruneEvents(new Date(Date.UTC(2026, 0, 1, 0, 0, 2)));
    // seq 1 and 2 were made before 00:00:02 and are removed; 3 is kept.
    const gone = await s.call("changes", { since: 1 });
    expect(gone.error).toMatchObject({ kind: "gone", oldest_kept: 2 });
    expect(gone.error.remedy).toMatch(/read the layer again in full/);
    expect((await s.call("changes", { since: 2 })).events.map((e: { seq: number }) => e.seq)).toEqual([3]);
    expect((await s.call("changes")).events.map((e: { seq: number }) => e.seq)).toEqual([3]);
    expect((await s.call("changes", { since: 0 })).events.map((e: { seq: number }) => e.seq)).toEqual([3]);
    expect((await s.call("changes", { since: "now" })).next_cursor).toBe(3);
  });

  it("does not call a cursor gone because another layer was pruned", async () => {
    const s = await connected();
    s.as("phone");
    await s.call("put", put("old.md", "x", 0, "box-b"));
    s.as("laptop");
    await s.call("put", put("a.md", "a"));
    await s.store.pruneEvents(new Date(Date.UTC(2026, 0, 1, 0, 0, 1)));
    // box-b's event is gone; the laptop reads shared, which lost nothing, and never reads box-b.
    expect((await s.call("changes", { since: 1 })).events.map((e: { seq: number }) => e.seq)).toEqual([2]);
    expect((await s.call("changes", { since: 0 })).error).toBeUndefined();
  });
});

describe("topics", () => {
  it("narrows to a layer, one note or a folder, and counts a rename at both its paths", async () => {
    const s = await connected();
    await s.call("put", put("notes/a.md", "a"));
    await s.call("put", put("notes/b.md", "b"));
    await s.call("put", put("other/c.md", "c"));
    await s.call("put", put("x.md", "x", 0, "box-a"));
    await s.call("rename", { layer: "shared", path: "notes/a.md", new_path: "moved/a.md", base_version: 1 });
    const paths = async (topic: Record<string, unknown>) => (await s.call("changes", { topic })).events.map((e: { path: string }) => e.path);
    expect(await paths({ layer: "box-a" })).toEqual(["x.md"]);
    expect(await paths({ layer: "shared", path: "notes/b.md" })).toEqual(["notes/b.md"]);
    expect(await paths({ layer: "shared", prefix: "notes/" })).toEqual(["notes/a.md", "notes/b.md", "moved/a.md"]);
    expect(await paths({ layer: "shared", prefix: "moved/" })).toEqual(["moved/a.md"]);
    expect(await paths({ layer: "shared", path: "notes/a.md" })).toEqual(["notes/a.md", "moved/a.md"]);
    expect(await paths({ layer: "shared", prefix: "" })).toHaveLength(4);
  });

  it("refuses a topic that names both a path and a prefix", async () => {
    const s = await connected();
    expect((await s.call("changes", { topic: { layer: "shared", path: "a.md", prefix: "a" } })).error.kind).toBe("input");
  });

  it("leaves out the caller's own changes when asked, and keeps them by default", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "by the laptop"));
    s.as("phone");
    await s.call("put", put("b.md", "by the phone"));
    expect((await s.call("changes")).events.map((e: { actor: string }) => e.actor)).toEqual(["laptop", "phone"]);
    expect((await s.call("changes", { include_self: false })).events.map((e: { actor: string }) => e.actor)).toEqual(["laptop"]);
    s.as("laptop");
    expect((await s.call("changes", { include_self: false })).events.map((e: { actor: string }) => e.actor)).toEqual(["phone"]);
  });
});

describe("rights", () => {
  it("shows a client only the changes of the layers it may read", async () => {
    const s = await connected();
    await s.call("put", put("s.md", "s"));
    await s.call("put", put("a.md", "a", 0, "box-a"));
    s.as("phone");
    await s.call("put", put("b.md", "b", 0, "box-b"));
    const layersFor = async (client: string) => {
      s.as(client);
      return (await s.call("changes")).events.map((e: { layer: string }) => e.layer);
    };
    expect(await layersFor("laptop")).toEqual(["shared", "box-a"]);
    expect(await layersFor("phone")).toEqual(["shared", "box-b"]);
    expect(await layersFor("indexer")).toEqual(["shared"]);
    expect(await layersFor("auditor")).toEqual(["box-a"]);
    expect(await layersFor("stranger")).toEqual([]);
  });

  it("refuses a topic in a layer the client may not read, as get does, and tells a stranger nothing", async () => {
    const s = await connected();
    await s.call("put", put("b.md", "b", 0, "box-a"));
    s.as("indexer");
    expect((await s.call("changes", { topic: { layer: "box-a" } })).error.kind).toBe("forbidden");
    expect((await s.call("get", { layer: "box-a", path: "b.md" })).error.kind).toBe("forbidden");
    expect((await s.call("changes", { topic: { layer: "nowhere" } })).error.kind).toBe("forbidden");
    expect(await s.call("changes", { since: "now" })).toEqual({ events: [], next_cursor: 0, has_more: false });
    s.as("stranger");
    expect(await s.call("changes")).toEqual({ events: [], next_cursor: 0, has_more: false });
  });

  it("does not move a cursor past a layer's changes for a client that may not read it", async () => {
    const s = await connected();
    await s.call("put", put("b.md", "b", 0, "box-a"));
    await s.call("put", put("s.md", "s"));
    s.as("indexer");
    const answer = await s.call("changes");
    expect(answer.events).toHaveLength(1);
    // The cursor never says how many changes the hidden layer had: it is the shown event's own seq.
    expect(answer.next_cursor).toBe(2);
  });

  it("classifies the tool as a read, and the write tools are as they were", () => {
    expect(POLICY["changes"]).toEqual({ access: "read" });
    expect(() => checkPolicy("notes", (server) => registerAll(server, {} as Deps), POLICY)).not.toThrow();
  });
});

describe("the pure rules", () => {
  it("names what the feed records for each way a note changes", () => {
    expect(eventOf("create", false, undefined)).toEqual({ kind: "created", fromPath: null });
    expect(eventOf("revive", false, undefined)).toEqual({ kind: "created", fromPath: null });
    expect(eventOf("restore", false, undefined)).toEqual({ kind: "created", fromPath: null });
    expect(eventOf("update", false, undefined)).toEqual({ kind: "updated", fromPath: null });
    expect(eventOf("archive", true, undefined)).toEqual({ kind: "archived", fromPath: null });
    expect(eventOf("rename", false, "old.md")).toEqual({ kind: "renamed", fromPath: "old.md" });
    expect(eventOf("rename", true, undefined)).toBeUndefined();
  });

  it("reads and writes a topic as text", () => {
    expect(parseTopic("shared")).toEqual({ layer: "shared" });
    expect(parseTopic("shared:notes/")).toEqual({ layer: "shared", prefix: "notes/" });
    expect(parseTopic("shared:notes/a.md")).toEqual({ layer: "shared", path: "notes/a.md" });
    expect(parseTopic("shared:")).toEqual({ layer: "shared", prefix: "" });
    expect(parseTopic(":a.md")).toHaveProperty("problem");
    expect(parseTopic("shared:../x/")).toHaveProperty("problem");
    for (const text of ["shared", "shared:notes/", "shared:notes/a.md"]) expect(topicText(parseTopic(text) as { layer: string })).toBe(text);
  });

  it("matches an event against a topic by either of its paths", () => {
    const moved = { path: "new/a.md", fromPath: "old/a.md" };
    expect(eventMatches(moved, { prefix: "old/" })).toBe(true);
    expect(eventMatches(moved, { path: "new/a.md" })).toBe(true);
    expect(eventMatches(moved, { path: "other.md" })).toBe(false);
    expect(eventMatches({ path: "a.md", fromPath: null }, {})).toBe(true);
  });

  it("names a note, a folder and a layer as resources, and updates each of them for a change", () => {
    expect(noteUri("shared", "notes/my idea.md")).toBe("notes://shared/notes/my%20idea.md");
    expect(parseNoteUri("notes://shared/notes/my%20idea.md")).toEqual({ layer: "shared", path: "notes/my idea.md" });
    expect(parseNoteUri("notes://shared/notes/")).toBeUndefined();
    expect(parseNoteUri("https://example.com/a.md")).toBeUndefined();
    expect(folderUri("shared", "")).toBe("notes://shared/");
    expect(updatedUris({ layer: "shared", path: "a/b/c.md", fromPath: null })).toEqual(["notes://shared/a/b/c.md", "notes://shared/", "notes://shared/a/", "notes://shared/a/b/"]);
    expect(updatedUris({ layer: "shared", path: "n/x.md", fromPath: "o/x.md" })).toEqual(["notes://shared/n/x.md", "notes://shared/", "notes://shared/n/", "notes://shared/o/x.md", "notes://shared/o/"]);
  });
});

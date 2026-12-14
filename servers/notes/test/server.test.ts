/**
 * The server as a client sees it, through the kit's guard, over an in-memory
 * store: the tools, their rights and their typed refusals. The SQL is held to
 * the same answers by store.pg.test.ts.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkPolicy, connectInMemory, guard, idempotentWrites, McpServer, requestContext } from "@foreverworks/mcp-kit";
import { describe, expect, it } from "vitest";

import type { Deps } from "../src/app/ports.js";
import { indexEntries, makeCatchUp } from "../src/app/usecases/indexes.js";
import { putNote } from "../src/app/usecases/notes.js";
import type { NotesConfig } from "../src/domain/config.js";
import { buildDeps } from "../src/composition.js";
import { loadConfig } from "../src/infra/config.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import type { Store } from "../src/app/ports.js";
import { memoryStore } from "./memoryStore.js";

const CONFIG: NotesConfig = {
  layers: { shared: { links: "report", indexes: ["index.md", "hubs/*.md"] }, "box-a": { links: "report", indexes: [] }, tidy: { links: "strict", indexes: [] } },
  clients: {
    laptop: { shared: "write", "box-a": "write", tidy: "write" },
    indexer: { shared: "read" },
  },
  maxNoteBytes: 200,
  eventRetentionDays: 30,
};

const connected = async (over: { readonly client?: string; readonly config?: NotesConfig } = {}) => {
  const store = memoryStore();
  let client = over.client ?? "laptop";
  let tick = 0;
  const config = async (): Promise<NotesConfig> => over.config ?? CONFIG;
  const deps: Deps = { config, store, client: () => client, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)), caughtUp: makeCatchUp(config, store) };
  const server = new McpServer({ name: "notes", version: "test" });
  registerAll(guard(server, { service: "notes", policy: POLICY, log: () => undefined }), deps);
  const mcp = await connectInMemory(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = (await mcp.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(result.content[0]?.text ?? "{}");
  };
  return { call, as: (name: string) => void (client = name), store, mcp };
};

const put = (path: string, content: string, base = 0, layer = "shared") => ({ layer, path, content, base_version: base });

describe("the tool surface", () => {
  it("lists the tools, arguments and descriptions of the snapshot, every one classified", async () => {
    const { mcp } = await connected();
    const { tools } = await mcp.listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("./tools.snapshot.json");
    expect(() => checkPolicy("notes", (s) => registerAll(s, buildDeps({})), POLICY)).not.toThrow();
    expect(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort()).toEqual(["changes", "export", "get", "history", "index", "list", "search"]);
    expect(idempotentWrites(POLICY)).toEqual(["import"]);
  });

  it("answers a tool that needs the config or the database with a config error naming the variable, from an empty environment", async () => {
    const server = new McpServer({ name: "notes", version: "test" });
    registerAll(guard(server, { service: "notes", policy: POLICY, log: () => undefined }), buildDeps({}));
    const mcp = await connectInMemory(server);
    const result = (await mcp.callTool({ name: "get", arguments: { layer: "shared", path: "a.md" } })) as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "{}").error).toMatchObject({ kind: "config", variable: "NOTES_CONFIG" });
  });

  it("takes the caller from the request's client, and stdio outside one", () => {
    const deps = buildDeps({});
    expect(deps.client()).toBe("stdio");
    expect(requestContext.run({ client: "indexer" }, () => deps.client())).toBe("indexer");
  });
});

describe("the config file", () => {
  const write = async (text: string): Promise<string> => {
    const path = join(await mkdtemp(join(tmpdir(), "notes-config-")), "notes.json");
    await writeFile(path, text);
    return path;
  };
  const failure = async (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined, (thrown: unknown) => thrown);

  it("reads layers, rights and the limit, with the defaults", async () => {
    const config = await loadConfig(await write(JSON.stringify({ layers: { shared: { links: "strict" }, "box-a": {} }, clients: { "box-a": { shared: "write" } } })));
    expect(config).toEqual({ layers: { shared: { links: "strict", indexes: [] }, "box-a": { links: "report", indexes: [] } }, clients: { "box-a": { shared: "write" } }, maxNoteBytes: 2 * 1024 * 1024, eventRetentionDays: 30 });
  });

  it("reads a layer's index patterns, and refuses one that is not a pattern, naming it", async () => {
    const config = await loadConfig(await write(JSON.stringify({ layers: { shared: { indexes: ["index.md", "hubs/**/*.md"] } } })));
    expect(config.layers["shared"]).toEqual({ links: "report", indexes: ["index.md", "hubs/**/*.md"] });
    for (const bad of ["", "/index.md", "a//b.md", "../x.md", "a\\b.md", "x/**y.md", "[ab].md", "dir/"]) {
      expect(JSON.stringify(await failure(loadConfig(await write(JSON.stringify({ layers: { shared: { indexes: [bad] } } })))))).toContain("NOTES_CONFIG");
    }
    expect(JSON.stringify(await failure(loadConfig(await write(JSON.stringify({ layers: { shared: { indexes: "index.md" } } })))))).toContain("NOTES_CONFIG");
    expect(JSON.stringify(await failure(loadConfig(await write(JSON.stringify({ layers: { shared: { index: ["a.md"] } } })))))).toContain("NOTES_CONFIG");
  });

  it("refuses a client that names a layer the file does not define, and says which", async () => {
    const thrown = await failure(loadConfig(await write(JSON.stringify({ layers: { shared: {} }, clients: { laptop: { sharde: "read" } } }))));
    expect(JSON.stringify(thrown)).toContain("sharde");
  });

  it("refuses an unknown right, a missing file and no path, naming the variable", async () => {
    expect(JSON.stringify(await failure(loadConfig(await write(JSON.stringify({ layers: { a: {} }, clients: { c: { a: "admin" } } })))))).toContain("NOTES_CONFIG");
    expect(JSON.stringify(await failure(loadConfig(join(tmpdir(), "no-such-notes.json"))))).toContain("NOTES_CONFIG");
    expect(JSON.stringify(await failure(loadConfig(undefined)))).toContain("NOTES_CONFIG");
  });
});

describe("rights", () => {
  it("refuses a read, a write and a list in a layer the client has no right to, as forbidden", async () => {
    const s = await connected({ client: "indexer" });
    for (const [name, args] of [
      ["get", { layer: "box-a", path: "a.md" }],
      ["history", { layer: "box-a", path: "a.md" }],
      ["export", { layer: "box-a" }],
      ["list", { layer: "box-a" }],
      ["search", { query: "x", layer: "box-a" }],
      ["put", put("a.md", "x", 0, "box-a")],
      ["import", { layer: "box-a", files: [] }],
    ] as const) {
      expect((await s.call(name, args)).error, name).toMatchObject({ kind: "forbidden" });
    }
  });

  it("lets a reader read and refuses it every write, even in a layer that exists", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "text"));
    s.as("indexer");
    expect((await s.call("get", { layer: "shared", path: "a.md" })).version).toBe(1);
    for (const [name, args] of [
      ["put", put("b.md", "x")],
      ["rename", { layer: "shared", path: "a.md", new_path: "c.md", base_version: 1 }],
      ["archive", { layer: "shared", path: "a.md", base_version: 1 }],
      ["import", { layer: "shared", files: [{ path: "z.md", content: "z" }] }],
    ] as const) {
      expect((await s.call(name, args)).error, name).toMatchObject({ kind: "forbidden" });
    }
  });

  it("gives an unknown client and an unknown layer nothing, and lists and searches only the layers a client reads", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "shared words"));
    await s.call("put", put("b.md", "private words", 0, "box-a"));
    expect((await s.call("get", { layer: "nowhere", path: "a.md" })).error.kind).toBe("forbidden");
    expect((await s.call("list")).items.map((i: { layer: string }) => i.layer).sort()).toEqual(["box-a", "shared"]);
    expect((await s.call("search", { query: "words" })).hits).toHaveLength(2);
    s.as("indexer");
    expect((await s.call("list")).items.map((i: { layer: string }) => i.layer)).toEqual(["shared"]);
    expect((await s.call("search", { query: "words" })).hits.map((h: { layer: string }) => h.layer)).toEqual(["shared"]);
    s.as("stranger");
    expect(await s.call("list")).toMatchObject({ items: [], has_more: false });
    expect((await s.call("put", put("x.md", "x"))).error.kind).toBe("forbidden");
  });
});

describe("writing", () => {
  it("creates a note, reads it back byte for byte, and keeps the version", async () => {
    const s = await connected();
    const content = "---\r\nname: Boiler\r\ntype: fact\r\n---\r\nBody\r\n";
    expect(await s.call("put", put("n/boiler.md", content))).toMatchObject({ version: 1, changed: true, unresolved_links: [] });
    const note = await s.call("get", { layer: "shared", path: "n/boiler.md" });
    expect(note).toMatchObject({ content, version: 1, archived: false, name: "Boiler", type: "fact", updated_by: "laptop" });
    expect(note.sha256).toHaveLength(64);
  });

  it("refuses base 0 on a live note as exists, and a wrong base as stale, each with the current note", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "one"));
    const exists = await s.call("put", put("a.md", "two"));
    expect(exists.error).toMatchObject({ kind: "exists", current: { content: "one", version: 1 } });
    await s.call("put", put("a.md", "two", 1));
    const stale = await s.call("put", put("a.md", "three", 1));
    expect(stale.error).toMatchObject({ kind: "stale", current: { content: "two", version: 2 } });
    expect((await s.call("put", put("a.md", "three", 9))).error.kind).toBe("stale");
    expect((await s.call("put", put("missing.md", "x", 1))).error.kind).toBe("not_found");
  });

  it("treats the same content as no change, with no new version", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "same"));
    expect(await s.call("put", put("a.md", "same", 1))).toMatchObject({ version: 1, changed: false });
    expect((await s.call("history", { layer: "shared", path: "a.md" })).versions).toHaveLength(1);
  });

  it("refuses a bad path, a bad text and a note over the limit with their own codes", async () => {
    const s = await connected();
    for (const path of ["/a.md", "a/../b.md", "a.txt", "a//b.md", "a\\b.md"]) expect((await s.call("put", put(path, "x"))).error.kind, path).toBe("input");
    expect((await s.call("put", put("a.md", "nul\u0000"))).error.kind).toBe("input");
    expect((await s.call("put", put("a.md", "x".repeat(201)))).error).toMatchObject({ kind: "too_large", limit: 200 });
    expect(await s.call("put", put("a.md", "x".repeat(200)))).toMatchObject({ version: 1 });
  });

  it("archives a note, hides it, and brings it back with its own version", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "text"));
    expect(await s.call("archive", { layer: "shared", path: "a.md", base_version: 1 })).toMatchObject({ version: 2, archived: true, changed: true });
    expect((await s.call("list")).items).toEqual([]);
    expect((await s.call("list", { include_archived: true })).items).toHaveLength(1);
    expect((await s.call("search", { query: "text" })).hits).toEqual([]);
    expect(await s.call("get", { layer: "shared", path: "a.md" })).toMatchObject({ archived: true, version: 2 });
    expect(await s.call("archive", { layer: "shared", path: "a.md", base_version: 2 })).toMatchObject({ version: 2, changed: false });
    expect((await s.call("put", put("a.md", "back", 1))).error.kind).toBe("stale");
    expect(await s.call("put", put("a.md", "back", 2))).toMatchObject({ version: 3, archived: false });
    expect((await s.call("history", { layer: "shared", path: "a.md" })).versions.map((v: { op: string }) => v.op)).toEqual(["restore", "archive", "create"]);
  });

  it("allows a new note over an archived path with base 0, continuing the history", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "one"));
    await s.call("archive", { layer: "shared", path: "a.md", base_version: 1 });
    expect(await s.call("put", put("a.md", "fresh"))).toMatchObject({ version: 3 });
    expect((await s.call("history", { layer: "shared", path: "a.md" })).versions.map((v: { op: string }) => v.op)).toEqual(["revive", "archive", "create"]);
  });

  it("renames a note, archiving the old path and refusing a taken one or a stale base", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "text"));
    await s.call("put", put("taken.md", "x"));
    expect((await s.call("rename", { layer: "shared", path: "a.md", new_path: "taken.md", base_version: 1 })).error).toMatchObject({ kind: "exists", current: { path: "taken.md" } });
    expect((await s.call("rename", { layer: "shared", path: "a.md", new_path: "b.md", base_version: 5 })).error.kind).toBe("stale");
    expect((await s.call("rename", { layer: "shared", path: "a.md", new_path: "b/../c.md", base_version: 1 })).error.kind).toBe("input");
    expect((await s.call("rename", { layer: "shared", path: "nope.md", new_path: "c.md", base_version: 1 })).error.kind).toBe("not_found");
    expect(await s.call("rename", { layer: "shared", path: "a.md", new_path: "b.md", base_version: 1 })).toMatchObject({ path: "b.md", version: 1, renamed_from: "a.md" });
    expect(await s.call("get", { layer: "shared", path: "a.md" })).toMatchObject({ archived: true, version: 2 });
    expect(await s.call("get", { layer: "shared", path: "b.md" })).toMatchObject({ archived: false, content: "text" });
  });
});

describe("links", () => {
  it("resolves a link by name, then by file name, and reports the ones that name nothing", async () => {
    const s = await connected();
    await s.call("put", put("people/ana.md", "---\nname: Ana Popescu\n---\nHi\n"));
    await s.call("put", put("topics/roof.md", "Roof\n"));
    const out = await s.call("put", put("hub.md", "See [[Ana Popescu]], [[roof|the roof]] and [[missing]].\n"));
    expect(out.unresolved_links).toEqual(["missing"]);
    expect((await s.call("get", { layer: "shared", path: "hub.md" })).links).toEqual([
      { target: "Ana Popescu", resolved: "people/ana.md" },
      { target: "roof", resolved: "topics/roof.md" },
      { target: "missing", resolved: null },
    ]);
  });

  it("settles a link again when its target appears, is renamed or is archived", async () => {
    const s = await connected();
    await s.call("put", put("hub.md", "[[later]]\n"));
    const linkOf = async () => (await s.call("get", { layer: "shared", path: "hub.md" })).links[0].resolved;
    expect(await linkOf()).toBeNull();
    await s.call("put", put("later.md", "x"));
    expect(await linkOf()).toBe("later.md");
    await s.call("rename", { layer: "shared", path: "later.md", new_path: "elsewhere/later.md", base_version: 1 });
    expect(await linkOf()).toBe("elsewhere/later.md");
    await s.call("archive", { layer: "shared", path: "elsewhere/later.md", base_version: 1 });
    expect(await linkOf()).toBeNull();
  });

  it("lets a strict layer rename a note whose links already dangled, but still refuses a new one", async () => {
    const s = await connected();
    await s.call("put", put("b.md", "b", 0, "tidy"));
    await s.call("put", put("a.md", "[[b]]\n", 0, "tidy"));
    await s.call("archive", { layer: "tidy", path: "b.md", base_version: 1 });
    expect(await s.call("rename", { layer: "tidy", path: "a.md", new_path: "moved/a.md", base_version: 1 })).toMatchObject({ path: "moved/a.md", unresolved_links: ["b"] });
    expect(await s.call("put", put("moved/a.md", "[[b]] [[new-dangling]]\n", 1, "tidy"))).toMatchObject({ error: { kind: "unresolved_links", unresolved_links: ["new-dangling"] } });
  });

  it("refuses in a strict layer a write that adds a dangling link, but not one it already had", async () => {
    const s = await connected();
    const refused = await s.call("put", put("a.md", "[[nowhere]]\n", 0, "tidy"));
    expect(refused.error).toMatchObject({ kind: "unresolved_links", unresolved_links: ["nowhere"] });
    expect((await s.call("get", { layer: "tidy", path: "a.md" })).error.kind).toBe("not_found");
    await s.call("put", put("b.md", "b", 0, "tidy"));
    expect(await s.call("put", put("a.md", "[[b]]\n", 0, "tidy"))).toMatchObject({ version: 1, unresolved_links: [] });
    await s.call("archive", { layer: "tidy", path: "b.md", base_version: 1 });
    // The link is dangling now, and editing the note around it is fine.
    expect(await s.call("put", put("a.md", "[[b]] and more\n", 1, "tidy"))).toMatchObject({ version: 2, unresolved_links: ["b"] });
  });
});

describe("export and import", () => {
  it("pages an export by cursor, archived notes included, every note once", async () => {
    const s = await connected();
    for (const n of [1, 2, 3, 4, 5]) await s.call("put", put(`n${n}.md`, `note ${n}`));
    await s.call("archive", { layer: "shared", path: "n2.md", base_version: 1 });
    await s.call("put", put("n3.md", "note 3 again", 1));
    const seen: string[] = [];
    let since: number | undefined;
    for (let page = 0; page < 10; page += 1) {
      const out = await s.call("export", { layer: "shared", limit: 2, ...(since === undefined ? {} : { since }) });
      seen.push(...out.files.map((f: { path: string }) => f.path));
      since = out.next_cursor;
      if (!out.has_more) break;
    }
    expect(seen.sort()).toEqual(["n1.md", "n2.md", "n3.md", "n4.md", "n5.md"]);
    const tail = await s.call("export", { layer: "shared", since });
    expect(tail).toMatchObject({ files: [], has_more: false, next_cursor: since });
    const all = await s.call("export", { layer: "shared" });
    expect(all.files.find((f: { path: string }) => f.path === "n2.md")).toMatchObject({ archived: true });
    expect(Object.keys(all.files[0]).sort()).toEqual(["archived", "content", "path", "sha256", "version"]);
  });

  it("imports files, and the same call again changes nothing", async () => {
    const s = await connected();
    expect(idempotentWrites(POLICY)).toContain("import");
    const files = [
      { path: "a.md", content: "---\nname: A\n---\n[[b]]\n" },
      { path: "b.md", content: "B\r\nno newline" },
    ];
    expect(await s.call("import", { layer: "shared", files })).toMatchObject({ created: 2, updated: 0, unchanged: 0, archived: 0, refused: [], warnings: [] });
    const before = s.store.notes().map((n) => [n.path, n.version, n.seq]);
    expect(await s.call("import", { layer: "shared", files })).toMatchObject({ created: 0, updated: 0, unchanged: 2, archived: 0, refused: [] });
    expect(s.store.notes().map((n) => [n.path, n.version, n.seq])).toEqual(before);
    expect((await s.call("get", { layer: "shared", path: "a.md" })).links).toEqual([{ target: "b", resolved: "b.md" }]);
  });

  it("updates changed files, archives deleted ones, and brings back an archived one", async () => {
    const s = await connected();
    await s.call("import", { layer: "shared", files: [{ path: "a.md", content: "1" }, { path: "b.md", content: "1" }, { path: "c.md", content: "1" }] });
    const out = await s.call("import", { layer: "shared", files: [{ path: "a.md", content: "2" }], deleted: ["b.md", "never.md"] });
    expect(out).toMatchObject({ created: 0, updated: 1, unchanged: 0, archived: 1, refused: [] });
    expect((await s.call("get", { layer: "shared", path: "b.md" })).archived).toBe(true);
    expect(await s.call("import", { layer: "shared", files: [{ path: "b.md", content: "1" }] })).toMatchObject({ updated: 1 });
    expect((await s.call("get", { layer: "shared", path: "b.md" })).archived).toBe(false);
    expect(await s.call("import", { layer: "shared", files: [{ path: "b.md", content: "1" }], deleted: ["b.md"] })).toMatchObject({ unchanged: 1, archived: 0, refused: [{ path: "b.md" }] });
  });

  it("archives exactly the live notes under complete_prefix that the files leave out", async () => {
    const s = await connected();
    await s.call("import", { layer: "shared", files: ["x/1.md", "x/2.md", "x/3.md", "y/1.md", "xx.md"].map((path) => ({ path, content: path })) });
    const out = await s.call("import", { layer: "shared", files: [{ path: "x/1.md", content: "x/1.md" }, { path: "x/3.md", content: "new" }], complete_prefix: "x/" });
    expect(out).toMatchObject({ created: 0, updated: 1, unchanged: 1, archived: 1 });
    const live = (await s.call("list", { layer: "shared" })).items.map((i: { path: string }) => i.path).sort();
    expect(live).toEqual(["x/1.md", "x/3.md", "xx.md", "y/1.md"]);
    expect(await s.call("import", { layer: "shared", files: [{ path: "x/1.md", content: "x/1.md" }, { path: "x/3.md", content: "new" }], complete_prefix: "x/" })).toMatchObject({ unchanged: 2, archived: 0, updated: 0 });
  });

  it("refuses a complete_prefix that is not a folder, and a call with more text than one import takes, doing nothing", async () => {
    const s = await connected({ config: { ...CONFIG, maxNoteBytes: 6 * 1024 * 1024 } });
    await s.call("import", { layer: "shared", files: [{ path: "x/1.md", content: "1" }] });
    expect((await s.call("import", { layer: "shared", files: [], complete_prefix: "x" })).error).toMatchObject({ kind: "input" });
    expect((await s.call("get", { layer: "shared", path: "x/1.md" })).archived).toBe(false);
    const big = "z".repeat(5 * 1024 * 1024);
    const out = await s.call("import", { layer: "shared", files: [{ path: "p.md", content: big }, { path: "q.md", content: big }] });
    expect(out.error).toMatchObject({ kind: "too_large", limit: 8 * 1024 * 1024 });
    expect((await s.call("get", { layer: "shared", path: "p.md" })).error.kind).toBe("not_found");
    expect(await s.call("import", { layer: "shared", files: [{ path: "p.md", content: big }] })).toMatchObject({ created: 1 });
  });

  it("keeps a leading byte order mark, and still reads the frontmatter after it", async () => {
    const s = await connected();
    const content = "\uFEFF---\nname: With mark\n---\nBody\n";
    await s.call("put", put("bom.md", content));
    expect(await s.call("get", { layer: "shared", path: "bom.md" })).toMatchObject({ content, name: "With mark" });
  });

  it("does not archive a note whose file was named but refused", async () => {
    const s = await connected();
    await s.call("import", { layer: "shared", files: [{ path: "x/1.md", content: "ok" }] });
    const out = await s.call("import", { layer: "shared", files: [{ path: "x/1.md", content: "z".repeat(500) }], complete_prefix: "x/" });
    expect(out.archived).toBe(0);
    expect(out.refused).toHaveLength(1);
    expect((await s.call("get", { layer: "shared", path: "x/1.md" })).archived).toBe(false);
  });

  it("refuses what cannot be a note, one file at a time, and warns about dangling links", async () => {
    const s = await connected();
    const out = await s.call("import", {
      layer: "shared",
      files: [{ path: "ok.md", content: "[[gone]]" }, { path: "../bad.md", content: "x" }, { path: "big.md", content: "x".repeat(300) }, { path: "nul.md", content: "a\u0000" }],
    });
    expect(out).toMatchObject({ created: 1 });
    expect(out.refused.map((r: { path: string }) => r.path)).toEqual(["../bad.md", "big.md", "nul.md"]);
    expect(out.warnings).toEqual([{ path: "ok.md", unresolved_links: ["gone"] }]);
    expect((await s.call("import", { layer: "shared", files: [], complete_prefix: "/abs" })).error.kind).toBe("input");
  });

  it("lets a strict layer's import link notes of the same call, in any order, and refuses a true dangling link", async () => {
    const s = await connected();
    const out = await s.call("import", {
      layer: "tidy",
      files: [{ path: "a.md", content: "[[b]]" }, { path: "b.md", content: "[[a]] [[c]]" }, { path: "c.md", content: "c" }],
    });
    expect(out).toMatchObject({ created: 3, refused: [], warnings: [] });
    expect((await s.call("get", { layer: "tidy", path: "a.md" })).links[0].resolved).toBe("b.md");
    const bad = await s.call("import", { layer: "tidy", files: [{ path: "d.md", content: "[[nothing]]" }] });
    expect(bad).toMatchObject({ created: 0, refused: [{ path: "d.md" }] });
    expect(bad.refused[0].reason).toContain("unresolved_links");
  });
});

describe("search and list", () => {
  it("finds notes by words of name, description and body, and narrows by type", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "---\nname: Heating\ntype: fact\n---\nThe boiler is serviced in autumn.\n"));
    await s.call("put", put("b.md", "---\ntype: person\n---\nThe boiler engineer is Ana.\n"));
    expect((await s.call("search", { query: "boiler" })).hits).toHaveLength(2);
    expect((await s.call("search", { query: "boiler", type: "person" })).hits.map((h: { path: string }) => h.path)).toEqual(["b.md"]);
    expect((await s.call("search", { query: "heating" })).hits.map((h: { path: string }) => h.path)).toEqual(["a.md"]);
    expect((await s.call("list", { type: "fact" })).items.map((i: { path: string }) => i.path)).toEqual(["a.md"]);
    expect((await s.call("list", { prefix: "b" })).items.map((i: { path: string }) => i.path)).toEqual(["b.md"]);
  });

  it("lists in order of change with a cursor, and says when there is more", async () => {
    const s = await connected();
    for (const n of [1, 2, 3]) await s.call("put", put(`n${n}.md`, `${n}`));
    const first = await s.call("list", { limit: 2 });
    expect(first).toMatchObject({ has_more: true });
    expect(first.items.map((i: { path: string }) => i.path)).toEqual(["n1.md", "n2.md"]);
    const rest = await s.call("list", { since: first.next_cursor });
    expect(rest.items.map((i: { path: string }) => i.path)).toEqual(["n3.md"]);
    expect((await s.call("list", { prefix: "/x" })).error.kind).toBe("input");
  });

  it("pages a history by a byte budget, newest first, and says when older versions remain", async () => {
    const s = await connected();
    await s.call("put", put("a.md", "one"));
    await s.call("put", put("a.md", "two", 1));
    expect(await s.call("history", { layer: "shared", path: "a.md", limit: 1 })).toMatchObject({ has_more: true });
    expect(await s.call("history", { layer: "shared", path: "a.md" })).toMatchObject({ has_more: false });
  });

  it("gives not_found for the history and the note of a path nobody wrote", async () => {
    const s = await connected();
    expect((await s.call("history", { layer: "shared", path: "no.md" })).error.kind).toBe("not_found");
    expect((await s.call("get", { layer: "shared", path: "no.md" })).error.kind).toBe("not_found");
  });
});

describe("index notes", () => {
  const HUB = ["# Hub", "", "## Guides", "- [Install](../guides/install.md): how to install", "- [Run](../guides/run.md) - how to run", "", "## Reference", "- [Config](../guides/config.md)"].join("\n");
  const entriesOf = async (s: Awaited<ReturnType<typeof connected>>, args: Record<string, unknown> = {}) => (await s.call("index", { layer: "shared", ...args })).entries as { index_path: string; section: string; position: number; title: string; target: string; hook: string | null }[];
  const brief = (entries: { index_path: string; section: string; position: number; target: string }[]) => entries.map((e) => [e.index_path, e.section, e.position, e.target]);

  it("keeps the lines of a note that a pattern names, and none of any other note", async () => {
    const s = await connected();
    await s.call("put", put("hubs/main.md", HUB));
    await s.call("put", put("other/list.md", HUB));
    expect(brief(await entriesOf(s))).toEqual([
      ["hubs/main.md", "Guides", 1, "guides/install.md"],
      ["hubs/main.md", "Guides", 2, "guides/run.md"],
      ["hubs/main.md", "Reference", 3, "guides/config.md"],
    ]);
    expect((await entriesOf(s))[0]).toMatchObject({ title: "Install", hook: "how to install" });
    expect(await s.call("index", { layer: "box-a" })).toMatchObject({ entries: [], has_more: false });
  });

  it("follows every write of the index note: an edit, an identical put, an archive and a put that brings it back", async () => {
    const s = await connected();
    await s.call("put", put("index.md", "- [A](a.md)\n- [B](b.md)"));
    expect(await entriesOf(s)).toHaveLength(2);
    await s.call("put", put("index.md", "- [A](a.md)\n- [B](b.md)", 1));
    expect(await entriesOf(s)).toHaveLength(2);
    await s.call("put", put("index.md", "## New\n- [C](c.md): hook", 1));
    expect(brief(await entriesOf(s))).toEqual([["index.md", "New", 1, "c.md"]]);
    await s.call("archive", { layer: "shared", path: "index.md", base_version: 2 });
    expect(await entriesOf(s)).toEqual([]);
    await s.call("put", put("index.md", "## New\n- [C](c.md): hook", 3));
    expect(brief(await entriesOf(s))).toEqual([["index.md", "New", 1, "c.md"]]);
  });

  it("moves the entries with a rename and reads them against the new folder; out of the patterns they go", async () => {
    const s = await connected();
    await s.call("put", put("hubs/a.md", "- [X](x.md)"));
    await s.call("rename", { layer: "shared", path: "hubs/a.md", new_path: "hubs/b.md", base_version: 1 });
    expect(brief(await entriesOf(s))).toEqual([["hubs/b.md", "", 1, "hubs/x.md"]]);
    await s.call("rename", { layer: "shared", path: "hubs/b.md", new_path: "elsewhere/b.md", base_version: 1 });
    expect(await entriesOf(s)).toEqual([]);
  });

  it("finds every line that points at a note: none, one or two; a renamed target is not rewritten in the index", async () => {
    const s = await connected();
    await s.call("put", put("index.md", "## A\n- [One](n/one.md)\n## B\n- [One again](n/one.md): hook\n- [Two](n/two.md)"));
    await s.call("put", put("hubs/side.md", "- [Elsewhere](../n/one.md)"));
    expect(brief(await entriesOf(s, { target: "n/one.md" }))).toEqual([["hubs/side.md", "", 1, "n/one.md"], ["index.md", "A", 1, "n/one.md"], ["index.md", "B", 2, "n/one.md"]]);
    expect(await entriesOf(s, { target: "n/three.md" })).toEqual([]);
    await s.call("put", put("n/two.md", "text"));
    await s.call("rename", { layer: "shared", path: "n/two.md", new_path: "n/moved.md", base_version: 1 });
    expect(await entriesOf(s, { target: "n/two.md" })).toHaveLength(1);
    expect(await entriesOf(s, { target: "n/moved.md" })).toEqual([]);
  });

  it("narrows by index note and by section, and pages with a limit", async () => {
    const s = await connected();
    await s.call("put", put("index.md", "- [Top](t.md)\n## A\n- [One](1.md)\n- [Two](2.md)\n## B\n- [Three](3.md)"));
    await s.call("put", put("hubs/h.md", "- [Four](4.md)"));
    expect((await entriesOf(s, { index_path: "hubs/h.md" })).map((e) => e.title)).toEqual(["Four"]);
    expect((await entriesOf(s, { section: "A" })).map((e) => e.title)).toEqual(["One", "Two"]);
    expect((await entriesOf(s, { section: "" })).map((e) => e.title)).toEqual(["Four", "Top"]);
    const page = await s.call("index", { layer: "shared", limit: 2 });
    expect(page).toMatchObject({ has_more: true });
    expect(page.entries.map((e: { title: string }) => e.title)).toEqual(["Four", "Top"]);
  });

  it("is filled by an import and emptied when the import archives the note", async () => {
    const s = await connected();
    expect(await s.call("import", { layer: "shared", files: [{ path: "index.md", content: "- [A](a.md)" }, { path: "hubs/h.md", content: "- [B](b.md)" }] })).toMatchObject({ created: 2 });
    expect(brief(await entriesOf(s))).toEqual([["hubs/h.md", "", 1, "hubs/b.md"], ["index.md", "", 1, "a.md"]]);
    expect(await s.call("import", { layer: "shared", files: [{ path: "index.md", content: "- [A](a.md)\n- [C](c.md)" }, { path: "hubs/h.md", content: "- [B](b.md)" }] })).toMatchObject({ updated: 1, unchanged: 1 });
    expect(await entriesOf(s, { index_path: "index.md" })).toHaveLength(2);
    await s.call("import", { layer: "shared", files: [{ path: "index.md", content: "- [A](a.md)\n- [C](c.md)" }], complete_prefix: "" });
    expect(brief(await entriesOf(s))).toEqual([["index.md", "", 1, "a.md"], ["index.md", "", 2, "c.md"]]);
  });

  it("is a read tool: a reader gets the entries, a client with no right to the layer is refused, a bad path is input", async () => {
    const s = await connected();
    await s.call("put", put("index.md", "- [A](a.md)"));
    s.as("indexer");
    expect(await entriesOf(s)).toHaveLength(1);
    expect((await s.call("index", { layer: "box-a" })).error).toMatchObject({ kind: "forbidden" });
    s.as("stranger");
    expect((await s.call("index", { layer: "shared" })).error).toMatchObject({ kind: "forbidden" });
    s.as("laptop");
    expect((await s.call("index", { layer: "shared", target: "a.txt" })).error).toMatchObject({ kind: "input" });
    expect((await s.call("index", { layer: "shared", index_path: "/x.md" })).error).toMatchObject({ kind: "input" });
  });

  it("brings the entries in step with the config the first time they are read after it changed", async () => {
    const store = memoryStore();
    const base: NotesConfig = { layers: { shared: { links: "report", indexes: [] } }, clients: { laptop: { shared: "write" } }, maxNoteBytes: 1024 * 1024, eventRetentionDays: 30 };
    // A new Deps is a new process: the catch-up runs again for it.
    const using = (indexes: readonly string[]): Deps => {
      const config = async (): Promise<NotesConfig> => ({ ...base, layers: { shared: { links: "report", indexes } } });
      return { config, store, client: () => "laptop", now: () => new Date(0), caughtUp: makeCatchUp(config, store) };
    };
    const before = using([]);
    await putNote(before, { layer: "shared", path: "index.md", content: "- [A](a.md)", baseVersion: 0 });
    await putNote(before, { layer: "shared", path: "list.md", content: "- [B](b.md)", baseVersion: 0 });
    expect((await indexEntries(before, { layer: "shared" })).entries).toEqual([]);

    const now = using(["index.md", "list.md"]);
    expect((await indexEntries(now, { layer: "shared" })).entries.map((e) => e.index_path)).toEqual(["index.md", "list.md"]);

    const narrower = using(["list.md"]);
    expect((await indexEntries(narrower, { layer: "shared" })).entries.map((e) => e.index_path)).toEqual(["list.md"]);
  });

  it("catches up as the server for every configured layer, whoever asks, and writes only where the entries differ", async () => {
    const store = memoryStore();
    let writes = 0;
    const counting: Store = {
      ...store,
      transaction: (work) => store.transaction((tx) => work({ ...tx, setIndexEntries: (layer, path, list) => (writes++, tx.setIndexEntries(layer, path, list)) })),
    };
    const make = (client: string, indexes: readonly string[]): Deps => {
      const config = async (): Promise<NotesConfig> => ({
        layers: { shared: { links: "report", indexes }, hidden: { links: "report", indexes: ["index.md"] } },
        clients: { laptop: { shared: "write", hidden: "write" }, reader: { shared: "read" } },
        maxNoteBytes: 1024 * 1024,
        eventRetentionDays: 30,
      });
      return { config, store: counting, client: () => client, now: () => new Date(0), caughtUp: makeCatchUp(config, counting) };
    };
    const writer = make("laptop", []);
    await putNote(writer, { layer: "shared", path: "index.md", content: "- [A](a.md)", baseVersion: 0 });
    await putNote(writer, { layer: "hidden", path: "index.md", content: "- [H](h.md)", baseVersion: 0 });
    writes = 0;

    // A reader of one layer starts the server after the config named an index there: the other layer, already in step, is read and left alone.
    const reader = make("reader", ["index.md"]);
    expect((await indexEntries(reader, { layer: "shared" })).entries.map((e) => e.title)).toEqual(["A"]);
    expect(writes).toBe(1);
    expect((await indexEntries(make("laptop", ["index.md"]), { layer: "hidden" })).entries.map((e) => e.title)).toEqual(["H"]);

    // The next start finds every table equal to its note, and reading writes nothing.
    writes = 0;
    const again = make("reader", ["index.md"]);
    await indexEntries(again, { layer: "shared" });
    await indexEntries(again, { layer: "shared" });
    expect(writes).toBe(0);
  });

  it("reads an index of any size in pages, with the cursor each page gives", async () => {
    const s = await connected();
    const list = (n: number, prefix: string): string => Array.from({ length: n }, (_, i) => `- [${prefix}${i}](${prefix}${i}.md)`).join("\n");
    await s.call("put", put("index.md", list(5, "a")));
    await s.call("put", put("hubs/two.md", list(3, "b")));
    const seen: string[] = [];
    let after: { index_path: string; position: number } | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page: { entries: { index_path: string; position: number; title: string }[]; has_more: boolean; next: { index_path: string; position: number } | null } = await s.call("index", { layer: "shared", limit: 3, ...(after === undefined ? {} : { after }) });
      seen.push(...page.entries.map((e) => `${e.index_path}#${e.position}`));
      expect(page.next === null).toBe(!page.has_more);
      if (page.next === null) break;
      after = page.next;
    }
    expect(seen).toEqual(["hubs/two.md#1", "hubs/two.md#2", "hubs/two.md#3", "index.md#1", "index.md#2", "index.md#3", "index.md#4", "index.md#5"]);
    expect((await s.call("index", { layer: "shared", after: { index_path: "index.md", position: 5 } })).entries).toEqual([]);
  });

  it("leaves no entries behind when the write is refused", async () => {
    const s = await connected({ config: { ...CONFIG, layers: { ...CONFIG.layers, tidy: { links: "strict", indexes: ["index.md"] } } } });
    expect((await s.call("put", put("index.md", "- [A](a.md) [[nowhere]]", 0, "tidy"))).error).toMatchObject({ kind: "unresolved_links" });
    expect((await s.call("index", { layer: "tidy" })).entries).toEqual([]);
  });
});

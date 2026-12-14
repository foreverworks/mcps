/**
 * Moving a collection to another server (export_collection, import_collection) and the server-wide limit on writes
 * running at once, over the MCP surface with an in-memory store.
 */
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";
import { afterEach, describe, expect, it } from "vitest";

import { parseFollowConfig } from "../src/app/follow/config.js";
import { makeFollower } from "../src/app/follow/follower.js";
import type { Deps, Follower, Store } from "../src/app/ports.js";
import { SYSTEM_SCOPE } from "../src/app/systemScope.js";
import { makeWriteSlots } from "../src/app/writeSlots.js";
import { parseExport, retarget } from "../src/domain/transfer.js";
import { makeSources } from "../src/infra/sources.js";
import { FILE } from "../src/domain/sources/file.js";
import { NOTES } from "../src/domain/sources/notes.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { accessDeps } from "./accessDeps.js";
import { fakeNotesServer, followDeps, until } from "./followHarness.js";

/** A server over `deps`, with each embedded text counted. */
const serve = async (deps: Deps) => {
  const server = new McpServer({ name: "rag", version: "test" });
  registerAll(guard(server, { service: "rag", policy: POLICY, log: () => undefined }), deps);
  const client = await connectInMemory(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(result.content[0]?.text ?? "{}");
  };
  return { call };
};

/** Deps with an inbox of its own and a counter of the texts embedded (the dimension probe aside). */
const withInbox = async (over: { readonly wrapStore?: (store: Store) => Store; readonly writeConcurrency?: number } = {}) => {
  const inbox = await mkdtemp(join(tmpdir(), "rag-transfer-"));
  const made = followDeps();
  const embedded: string[] = [];
  const model = made.deps.models()[0];
  if (model === undefined) throw new Error("no model");
  const deps: Deps = {
    ...made.deps,
    ...accessDeps({ writeConcurrency: over.writeConcurrency ?? 2 }),
    store: over.wrapStore === undefined ? made.store : over.wrapStore(made.store),
    sources: makeSources([inbox], { maxBytes: 1024 * 1024 }),
    models: () => [{ ...model, embedder: { ...model.embedder, embed: async (texts, options) => (texts.length === 1 && texts[0] === "dimension" ? undefined : embedded.push(...texts), model.embedder.embed(texts, options)) } }],
  };
  return { inbox, deps, store: made.store, embedded };
};

/** A promise and the function that settles it. */
const opened = () => {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

const running: Follower[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((f) => f.stop()));
});

describe("write slots", () => {
  it("runs at most the limit at once, the rest in the order they came", async () => {
    const slots = makeWriteSlots(2);
    const gates = [0, 1, 2, 3].map(() => opened());
    const started: number[] = [];
    const done = gates.map((gate, i) =>
      slots(async () => {
        started.push(i);
        await gate.promise;
        return i;
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toEqual([0, 1]);
    gates[1]?.resolve();
    await done[1];
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toEqual([0, 1, 2]);
    gates[0]?.resolve();
    gates[2]?.resolve();
    gates[3]?.resolve();
    expect(await Promise.all(done)).toEqual([0, 1, 2, 3]);
  });

  it("frees a slot when the work fails", async () => {
    const slots = makeWriteSlots(1);
    await expect(slots(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await slots(async () => "next")).toBe("next");
  });

  it("holds the third index_path while two write, and answers a search meanwhile", async () => {
    const gate = opened();
    let saving = 0;
    const t = await withInbox({
      wrapStore: (store) => ({
        ...store,
        saveDocument: async (...args) => {
          saving += 1;
          await gate.promise;
          return store.saveDocument(...args);
        },
      }),
    });
    for (const name of ["a", "b", "c"]) await writeFile(join(t.inbox, `${name}.md`), `# ${name}\n\nThe ${name} note is about apples.`);
    await writeFile(join(t.inbox, "seed.md"), "# Seed\n\nThe orchard grows apples and pears.");
    const s = await serve(t.deps);
    await s.call("create_collection", { name: "docs", source_kind: "file" });
    // A document to find, saved before the gate is in the way.
    await t.store.saveDocument(SYSTEM_SCOPE, "docs", { source: "file:/seed", source_kind: "file", ref: "file:/seed", version: "a".repeat(64), meta: {}, sha256: "a".repeat(64), size: 1, kind: "markdown", pages: undefined, extraction: "markdown" }, [
      { id: "seed", ordinal: 0, location: "", body: "The orchard grows apples and pears.", embedding: (await t.deps.models()[0]?.embedder.embed(["The orchard grows apples and pears."]))?.[0] ?? [] },
    ]);
    const writes = ["a", "b", "c"].map((name) => s.call("index_path", { collection: "docs", path: join(t.inbox, `${name}.md`) }));
    await until(() => saving === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(saving).toBe(2);
    const found = await s.call("search", { query: "Which fruit does the orchard grow?", also: ["orchard fruit", "what grows in the orchard"], collections: ["docs"] });
    expect(found.results.map((r: { source: string }) => r.source)).toContain("file:/seed");
    gate.resolve();
    expect((await Promise.all(writes)).map((w) => w.indexed)).toEqual([1, 1, 1]);
    expect(saving).toBe(3);
  });
});

describe("export_collection and import_collection", () => {
  it("moves a folder's files into a notes layer, and the layer's follower then embeds nothing", async () => {
    const source = await withInbox();
    const notes: Record<string, string> = {
      "greenhouse.md": "# Greenhouse\n\nThe greenhouse is watered early in the morning, before the sun is on the glass.",
      "plans/spring.md": "# Spring\n\nTomato seedlings go into the greenhouse in April, peppers two weeks later.",
    };
    for (const [path, text] of Object.entries(notes)) {
      await mkdir(join(source.inbox, "layers", path, ".."), { recursive: true });
      await writeFile(join(source.inbox, "layers", path), text);
    }
    const a = await serve(source.deps);
    await a.call("create_collection", { name: "files", source_kind: "file" });
    expect((await a.call("index_path", { collection: "files", path: join(source.inbox, "layers") })).indexed).toBe(2);
    const exported = await a.call("export_collection", { collection: "files" });
    expect(exported).toMatchObject({ collection: "files", source_kind: "file", model: "test/embed@r1", documents: 2, chunks: 2 });
    const text = gunzipSync(await readFile(exported.file.path)).toString("utf8");
    const parsed = parseExport(text);
    expect(parsed.ok && parsed.documents.map((d) => d.ref).sort()).toEqual([`file:${join(source.inbox, "layers", "greenhouse.md")}`, `file:${join(source.inbox, "layers", "plans", "spring.md")}`]);

    // The other server: a notes collection the follower of layer box-a fills.
    const target = await withInbox();
    await writeFile(join(target.inbox, "files.jsonl.gz"), await readFile(exported.file.path));
    const b = await serve(target.deps);
    const description = "Mirror of the box-a layer";
    await b.call("create_collection", { name: "layers", source_kind: "notes", description });
    const imported = await b.call("import_collection", { collection: "layers", file: { path: join(target.inbox, "files.jsonl.gz") }, rekey: { from: `file:${join(source.inbox, "layers")}/`, to: "notes:box-a/" } });
    expect(imported).toMatchObject({ collection: "layers", documents: 2, added: 2, skipped: 0, refused: 0, chunks_added: 2, embedded: 0 });
    expect(target.embedded).toEqual([]);
    const stored = await target.store.document(SYSTEM_SCOPE, "layers", "notes:box-a/plans/spring.md");
    expect(stored).toMatchObject({ source_kind: "notes", version: "0", meta: { layer: "box-a", path: "plans/spring.md" } });

    // Importing again adds nothing.
    expect(await b.call("import_collection", { collection: "layers", file: { path: join(target.inbox, "files.jsonl.gz") }, rekey: { from: `file:${join(source.inbox, "layers")}/`, to: "notes:box-a/" } })).toMatchObject({ added: 0, skipped: 2 });

    // The notes server holds the same bytes: the follower describes each note and embeds nothing.
    const { server, feed } = fakeNotesServer();
    for (const [path, body] of Object.entries(notes)) server.put("box-a", path, body);
    const config = parseFollowConfig(JSON.stringify({ url: "http://notes.example.com:8525/mcp", token_file: "/run/secrets/notes-token", reconcile_minutes: 60, follows: [{ layer: "box-a", prefix: "", recursive: true, collection: "layers", description }] }));
    const follower = makeFollower({ deps: target.deps, config, feed, log: () => undefined, windowMs: 15, retryMinMs: 5, retryMaxMs: 20, repairMs: 40, concurrency: 3 });
    running.push(follower);
    follower.start();
    await until(() => follower.status().follows[0]?.last_reconcile !== undefined);
    expect(follower.status().follows[0]?.last_reconcile).toMatchObject({ notes: 2, indexed: 0, unchanged: 2, failed: 0 });
    expect(target.embedded).toEqual([]);
    expect((await target.store.document(SYSTEM_SCOPE, "layers", "notes:box-a/plans/spring.md"))?.version).toBe("1");
  });

  it("refuses a file made with another model, and a document the destination kind cannot hold", async () => {
    const t = await withInbox();
    const s = await serve(t.deps);
    await s.call("create_collection", { name: "files", source_kind: "file" });
    await writeFile(join(t.inbox, "a.md"), "# A\n\nA note.");
    await s.call("index_path", { collection: "files", path: join(t.inbox, "a.md") });
    const exported = await s.call("export_collection", { collection: "files" });
    const lines = gunzipSync(await readFile(exported.file.path)).toString("utf8").trim().split("\n");
    const header = JSON.parse(lines[0] ?? "{}");
    const { gzipSync } = await import("node:zlib");
    await writeFile(join(t.inbox, "other.jsonl.gz"), gzipSync([JSON.stringify({ ...header, collection: { ...header.collection, model: "other/embed@r9" } }), ...lines.slice(1)].join("\n")));
    await s.call("create_collection", { name: "copy", source_kind: "file" });
    const mismatch = await s.call("import_collection", { collection: "copy", file: { path: join(t.inbox, "other.jsonl.gz") } });
    expect(mismatch.error.kind).toBe("mismatch");
    // A file path is no note: without a rekey into a layer, the notes collection refuses each document.
    await s.call("create_collection", { name: "layer", source_kind: "notes" });
    await writeFile(join(t.inbox, "same.jsonl.gz"), await readFile(exported.file.path));
    const refused = await s.call("import_collection", { collection: "layer", file: { path: join(t.inbox, "same.jsonl.gz") } });
    expect(refused).toMatchObject({ added: 0, refused: 1 });
  });

  it("keeps a document's version and origin within one kind, and resets the version across kinds", () => {
    const doc = { line: 2, source: "file:/a/b.md", ref: "file:/a/b.md", source_kind: "file", version: "f".repeat(64), meta: { modified: "2026-01-01T00:00:00Z" }, sha256: "f".repeat(64), size: 3, kind: "markdown", extraction: "markdown", origin: "file:/a/b.md", chunks: [] };
    const moved = retarget(doc, NOTES, { from: "file:/a/", to: "notes:box-a/" });
    expect(moved.ok && moved.value).toMatchObject({ described: { ref: "notes:box-a/b.md", key: "notes:box-a/b.md", version: "0", meta: { layer: "box-a", path: "b.md", modified: "2026-01-01T00:00:00.000Z" } }, origin: undefined });
    const outside = retarget(doc, NOTES, { from: "file:/elsewhere/", to: "notes:box-a/" });
    expect(outside.ok).toBe(false);
  });

  it("gives a document stored before versions, exported without one, its sha256 as version within the file kind", () => {
    const doc = { line: 2, source: "file:/a/b.md", ref: "file:/a/b.md", source_kind: "file", version: undefined, meta: {}, sha256: "e".repeat(64), size: 3, kind: "markdown", extraction: "markdown", origin: "/a/b.md", chunks: [] };
    const kept = retarget(doc, FILE, undefined);
    expect(kept.ok && kept.value).toMatchObject({ described: { ref: "file:/a/b.md", version: "e".repeat(64) }, origin: "/a/b.md" });
    const versioned = retarget({ ...doc, version: "d".repeat(64) }, FILE, undefined);
    expect(versioned.ok && versioned.value.described.version).toBe("d".repeat(64));
  });
});

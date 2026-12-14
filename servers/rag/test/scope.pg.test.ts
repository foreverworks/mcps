/**
 * The proof that each client sees and changes only what its rights give it, against Postgres with pgvector, as
 * store.pg.test.ts runs (opt-in: RAG_TEST_DATABASE_URL). Two box clients see the fleet layer and their own of a
 * notes collection, a writer writes one collection, a layer writer writes the notes collection but sees one layer,
 * an administrator sees everything, and a client the rights file does not name sees nothing. Every tool the
 * server lists has a case: a tool added later without one fails the test.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { connectInMemory, guard, McpServer, requestContext } from "@foreverworks/mcp-kit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { Deps, DocumentToStore } from "../src/app/ports.js";
import { SYSTEM_SCOPE } from "../src/app/systemScope.js";
import { createCollection } from "../src/app/usecases/collections.js";
import { chunkId } from "../src/domain/chunk.js";
import { scopeFor, type Rights } from "../src/domain/rights.js";
import { makePool, poolConfigOf } from "../src/infra/database.js";
import { makeExtractor } from "../src/infra/extract.js";
import { makeSources } from "../src/infra/sources.js";
import { makeStore } from "../src/infra/store.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { makeWriteSlots } from "../src/app/writeSlots.js";
import { accessDeps } from "./accessDeps.js";
import { fakeEmbed, fakeRerankScore } from "./memoryStore.js";

const adminUrl = inject("ragTestDatabaseUrl");

const DIMENSION = 64;

/** The rights, with the folders each writer may name files in: inside the test's inbox, made at start. */
const rightsFor = (inbox: string): Rights => ({
  clients: {
    "box-a": { read: ["memory", "files", "big"], write: [], layers: ["fleet", "box-a"], admin: false },
    "box-b": { read: ["memory", "files", "big"], write: [], layers: ["fleet", "box-b"], admin: false },
    "box-a-only": { read: ["big"], write: [], layers: ["box-a"], admin: false },
    writer: { read: [], write: ["files"], layers: [], paths: [join(inbox, "docs")], admin: false },
    "layer-writer": { read: [], write: ["memory"], layers: ["box-a"], paths: [join(inbox, "docs")], admin: false },
    // Sees the fleet layer and its own, writes only its own, and names files only in its own upload folder.
    "box-a-writer": { read: [], write: ["memory", "files"], layers: ["fleet", "box-a"], write_layers: ["box-a"], paths: [join(inbox, "uploads", "box-a")], admin: false },
    admin: { read: ["*"], write: ["*"], layers: ["*"], admin: true },
  },
});
let RIGHTS: Rights = { clients: {} };

/** What box-a must never receive: box-b's text and keys, the unreadable collection's name and text. */
const FORBIDDEN = ["zanzibar", "notes:box-b", "box-b/", "quokka", "vault"];

/** A file argument carrying the bytes themselves, as a client sends a file that is not in a folder its rights list. */
const inline = (text: string) => ({ content_base64: Buffer.from(text).toString("base64"), sha256: createHash("sha256").update(text).digest("hex"), filename: "upload.jsonl" });

const unit = (index: number, dimension = DIMENSION): number[] => Array.from({ length: dimension }, (_, i) => (i === index ? 1 : 0));
const normalised = (v: readonly number[]): number[] => {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / n);
};

describe.skipIf(adminUrl === "")("each client's rights, against Postgres", () => {
  const database = `rag_scope_${randomBytes(6).toString("hex")}`;
  const url = (() => {
    if (adminUrl === "") return "";
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    return u.href;
  })();
  const pool = makePool({ RAG_DATABASE_URL: url });
  const store = makeStore(pool);
  let inbox = "";
  let deps: Deps;
  /** The documents of the collection whose recall is checked under a selective scope. */
  const big = { a1: "notes:box-a/recall/best.md", a2: "notes:box-a/recall/second.md", a3: "notes:box-a/recall/far.md" };

  const save = async (collection: string, kind: string, ref: string, text: string, embedding: readonly number[] = fakeEmbed(text, DIMENSION)) => {
    const meta =
      kind === "notes"
        ? (() => {
            const [layer = "", ...path] = ref.slice("notes:".length).split("/");
            return { layer, path: path.join("/"), modified: "2026-01-01T00:00:00.000Z" };
          })()
        : {};
    const document: DocumentToStore = { source: ref, source_kind: kind, ref, version: kind === "notes" ? "1" : "a".repeat(64), meta, sha256: "b".repeat(64), size: text.length, kind: "markdown", pages: undefined, extraction: "markdown" };
    await store.saveDocument(SYSTEM_SCOPE, collection, document, [{ id: chunkId(ref, "", text, 0), ordinal: 0, location: "", body: text, embedding }]);
  };

  beforeAll(async () => {
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`CREATE DATABASE ${database}`);
    } finally {
      await admin.end();
    }
    inbox = await mkdtemp(join(tmpdir(), "rag-scope-inbox-"));
    RIGHTS = rightsFor(inbox);
    await mkdir(join(inbox, "docs"), { recursive: true });
    await writeFile(join(inbox, "docs", "lease.md"), "# Lease\n\nThe tenant pays the rent by the fifth day of each month.");
    await writeFile(join(inbox, "docs", "other-layer.md"), "---\nrag:\n  ref: notes:box-b/planted.md\n  version: 1\n  meta: {layer: box-b, path: planted.md, modified: 2026-01-01T00:00:00Z}\n---\nA note planted in another box's layer.");
    deps = {
      ...accessDeps({ rights: RIGHTS }),
      localOnly: new Set(),
      localOnlyInvalid: [],
      namedOnly: new Set(),
      namedOnlyInvalid: [],
      store,
      models: () => [{ name: "default", embedder: { info: async () => ({ model: "test/embed", revision: "r1" }), embed: async (texts) => texts.map((t) => fakeEmbed(t, DIMENSION)) }, remote: {} }],
      providers: { cloudflare: { missing: async () => ["RAG_CLOUDFLARE_ACCOUNT_ID"] } },
      reranker: { info: async () => ({ model: "test/rerank" }), rerank: async (query, texts) => texts.map((t, index) => ({ index, score: fakeRerankScore(query, t) })).sort((a, b) => b.score - a.score) },
      extractor: makeExtractor(),
      sources: makeSources([inbox], { maxBytes: 64 * 1024 * 1024 }),
      settings: { language: "eng", embedBatch: 8, rerankBatch: 8, remoteConcurrency: 2 },
      now: () => new Date("2026-01-02T00:00:00Z"),
    };
    for (const [name, kind] of [["memory", "notes"], ["files", "file"], ["vault", "file"], ["big", "notes"]] as const) await createCollection(deps, SYSTEM_SCOPE, { name, sourceKind: kind });
    await save("memory", "notes", "notes:fleet/greenhouse.md", "The greenhouse is watered early in the morning.");
    await save("memory", "notes", "notes:box-a/tomatoes.md", "Tomato seedlings go into the greenhouse in April.");
    await save("memory", "notes", "notes:box-b/orchard.md", "The zanzibar orchard behind the greenhouse is watered at noon.");
    await save("files", "file", "file:/srv/docs/rent.md", "The rent is paid by the fifth day of each month.");
    await save("vault", "file", "file:/srv/vault/code.md", "The quokka code opens the greenhouse door.");
    // 2,000 fleet notes nearer every question below than any box-a note, and three box-a notes.
    const pooled = await pool();
    const sources = Array.from({ length: 2000 }, (_, i) => `notes:fleet/recall/${String(i).padStart(4, "0")}.md`);
    const vectors = sources.map((_, i) => normalised(unit(0).map((x, d) => x + (d === 1 + (i % 59) ? 0.05 : 0) + (d === 60 ? (i % 7) * 0.001 : 0))));
    await pooled.query(
      `INSERT INTO rag_document (collection, source, sha256, size, kind, extraction, source_kind, ref, source_version, meta)
       SELECT 'big', s, repeat('c', 64), 10, 'markdown', 'markdown', 'notes', s, '1', jsonb_build_object('layer', 'fleet', 'path', substr(s, 13), 'modified', '2026-01-01T00:00:00.000Z')
       FROM unnest($1::text[]) AS s`,
      [sources],
    );
    await pooled.query(
      `INSERT INTO rag_chunk (collection, source, id, ordinal, location, body, embedding, fts)
       SELECT 'big', u.s, u.id, 0, '', 'A fleet note about recall.', u.v::vector, to_tsvector('simple', 'A fleet note about recall.')
       FROM unnest($1::text[], $2::text[], $3::text[]) AS u(s, id, v)`,
      [sources, sources.map((s) => chunkId(s, "", "A fleet note about recall.", 0)), vectors.map((v) => `[${v.join(",")}]`)],
    );
    await save("big", "notes", big.a1, "The best box-a answer.", normalised(unit(0).map((x, d) => 0.8 * x + (d === 61 ? 0.6 : 0))));
    await save("big", "notes", big.a2, "The second box-a note.", normalised(unit(0).map((x, d) => 0.6 * x + (d === 62 ? 0.8 : 0))));
    await save("big", "notes", big.a3, "A box-a note far from everything.", unit(63));
  }, 120_000);

  afterAll(async () => {
    await (await pool()).end();
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }, 60_000);

  /** A connection as one client: its scope fixed, so each call is that client's. */
  const as = async (client: string, over: Partial<Deps> = {}) => {
    const server = new McpServer({ name: "rag", version: "test" });
    registerAll(guard(server, { service: "rag", policy: POLICY, log: () => undefined }), { ...deps, ...over, scopeOf: () => scopeFor(RIGHTS, client) });
    const connection = await connectInMemory(server);
    const raw = async (name: string, args: Record<string, unknown> = {}): Promise<{ readonly text: string; readonly error: boolean }> => {
      const result = (await connection.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string }[] };
      return { text: result.content.map((c) => c.text ?? "").join("\n"), error: result.isError === true };
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => JSON.parse((await raw(name, args)).text.split("\n")[0] ?? "{}");
    return { raw, call, connection };
  };

  /** Nothing box-a may not see appears anywhere in the answer. */
  const clean = (text: string): void => {
    for (const word of FORBIDDEN) expect(text, `the answer holds "${word}"`).not.toContain(word);
  };

  /** A name outside the scope is answered exactly as a name that does not exist. */
  const alike = async (client: Awaited<ReturnType<typeof as>>, tool: string, hidden: Record<string, unknown>, missing: Record<string, unknown>, names: readonly [string, string][]) => {
    const a = await client.raw(tool, hidden);
    const b = await client.raw(tool, missing);
    let expected = b.text;
    for (const [shown, absent] of names) expected = expected.replaceAll(absent, shown);
    expect(a.error, `${tool}: ${a.text}`).toBe(b.error);
    expect(a.text, tool).toBe(expected);
  };

  const ask = { query: "When is the greenhouse watered?", also: ["greenhouse watering time", "watering schedule of the greenhouse"] };

  it("gives box-a, for every tool, nothing of box-b's layer or of a collection it cannot read, and the same error as for what does not exist", async () => {
    const a = await as("box-a");
    const vault: [string, string][] = [["vault", "nosuch"]];
    const exported = async () => {
      const out = await a.call("export_collection", { collection: "memory" });
      return gunzipSync(await readFile(out.file.path)).toString("utf8");
    };
    const exportFile = join(inbox, "box-b-export.jsonl.gz");
    const cases: Readonly<Record<string, () => Promise<void>>> = {
      health: async () => {
        const health = await a.raw("health");
        clean(health.text);
        expect(JSON.parse(health.text).rights).toBe("on");
        expect(JSON.parse(health.text).database.collections).toBe(3);
      },
      list_collections: async () => {
        const listed = await a.raw("list_collections");
        clean(listed.text);
        const counts = Object.fromEntries((JSON.parse(listed.text).collections as { name: string; documents: number }[]).map((c) => [c.name, c.documents]));
        expect(counts).toEqual({ big: 2003, files: 1, memory: 2 });
      },
      create_collection: () => alike(a, "create_collection", { name: "vault", source_kind: "file" }, { name: "nosuch", source_kind: "file" }, vault),
      snapshot_collections: () => alike(a, "snapshot_collections", { copies: [{ from: "vault", name: "copy" }] }, { copies: [{ from: "nosuch", name: "copy" }] }, vault),
      drop_collection: () => alike(a, "drop_collection", { name: "vault" }, { name: "nosuch" }, vault),
      index_path: () => alike(a, "index_path", { collection: "vault", path: join(inbox, "docs") }, { collection: "nosuch", path: join(inbox, "docs") }, vault),
      import_chunks: () => alike(a, "import_chunks", { collection: "vault", file: { path: join(inbox, "docs", "lease.md") }, model: "test/embed@r1" }, { collection: "nosuch", file: { path: join(inbox, "docs", "lease.md") }, model: "test/embed@r1" }, vault),
      remove_source: () => alike(a, "remove_source", { collection: "vault", path: "file:/srv/vault/code.md" }, { collection: "nosuch", path: "file:/srv/vault/code.md" }, vault),
      list_sources: async () => {
        const listed = await a.raw("list_sources", { collection: "memory" });
        clean(listed.text);
        expect(JSON.parse(listed.text).total).toBe(2);
        await alike(a, "list_sources", { collection: "vault" }, { collection: "nosuch" }, vault);
      },
      search: async () => {
        const found = await a.raw("search", ask);
        clean(found.text);
        expect(JSON.parse(found.text).results.length).toBeGreaterThan(0);
        await alike(a, "search", { ...ask, collections: ["vault"] }, { ...ask, collections: ["nosuch"] }, vault);
        // Named outright, box-b's prefix finds nothing either.
        clean((await a.raw("search", { ...ask, collections: ["memory"], source_prefix: "notes:box-b/" })).text.replaceAll("notes:box-b/", ""));
      },
      expand: async () => {
        const hidden = chunkId("notes:box-b/orchard.md", "", "The zanzibar orchard behind the greenhouse is watered at noon.", 0);
        await alike(a, "expand", { collection: "memory", id: hidden }, { collection: "memory", id: "0".repeat(hidden.length) }, [[hidden, "0".repeat(hidden.length)]]);
        await alike(a, "expand", { collection: "vault", id: hidden }, { collection: "nosuch", id: hidden }, vault);
      },
      read_document: async () => {
        await alike(a, "read_document", { collection: "memory", source: "notes:box-b/orchard.md" }, { collection: "memory", source: "notes:box-b/nothing.md" }, [["orchard", "nothing"]]);
        await alike(a, "read_document", { collection: "vault", source: "file:/srv/vault/code.md" }, { collection: "nosuch", source: "file:/srv/vault/code.md" }, vault);
      },
      similar: async () => {
        const found = await a.raw("similar", { collection: "memory", source: "notes:fleet/greenhouse.md", candidates: 50 });
        clean(found.text);
        expect(JSON.parse(found.text).results.map((r: { source: string }) => r.source)).toEqual(["notes:box-a/tomatoes.md"]);
        await alike(a, "similar", { collection: "memory", source: "notes:box-b/orchard.md" }, { collection: "memory", source: "notes:box-b/nothing.md" }, [["orchard", "nothing"]]);
        await alike(a, "similar", { collection: "vault", source: "file:/srv/vault/code.md" }, { collection: "nosuch", source: "file:/srv/vault/code.md" }, vault);
      },
      export_collection: async () => {
        const text = await exported();
        clean(text);
        expect(text.trim().split("\n")).toHaveLength(3);
        await alike(a, "export_collection", { collection: "vault" }, { collection: "nosuch" }, vault);
      },
      import_collection: async () => {
        // An export of the whole collection, made by the administrator, which box-a cannot import anywhere.
        const admin = await as("admin");
        const out = await admin.call("export_collection", { collection: "memory" });
        await writeFile(exportFile, await readFile(out.file.path));
        await alike(a, "import_collection", { collection: "vault", file: { path: exportFile } }, { collection: "nosuch", file: { path: exportFile } }, vault);
        const refused = await a.raw("import_collection", { collection: "memory", file: { path: exportFile } });
        expect(refused.error).toBe(true);
        clean(refused.text);
        expect(JSON.parse(refused.text).error.kind).toBe("forbidden");
      },
    };
    const { tools } = await a.connection.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names.filter((n) => cases[n] === undefined), "tools without a leak case").toEqual([]);
    for (const name of names) await (cases[name] as () => Promise<void>)();
  }, 60_000);

  it("gives a client the rights file does not name nothing at all", async () => {
    const s = await as("stranger");
    expect((await s.call("list_collections")).collections).toEqual([]);
    const health = await s.raw("health");
    clean(health.text);
    expect(health.text).not.toContain("memory");
    expect((await s.call("search", ask)).results).toEqual([]);
    await alike(s, "list_sources", { collection: "memory" }, { collection: "nosuch" }, [["memory", "nosuch"]]);
  });

  it("names the clients to an administrator only, never a token", async () => {
    expect((await (await as("admin")).call("health")).clients).toEqual(Object.keys(RIGHTS.clients).sort());
    expect((await (await as("box-a")).call("health")).clients).toBeUndefined();
  });

  it("reads the client from the call: the name of the token it came with", async () => {
    const server = new McpServer({ name: "rag", version: "test" });
    registerAll(guard(server, { service: "rag", policy: POLICY, log: () => undefined }), deps);
    const client = await connectInMemory(server);
    const listed = async (): Promise<string[]> => {
      const result = (await client.callTool({ name: "list_collections", arguments: {} })) as { content: { text: string }[] };
      return (JSON.parse(result.content[0]?.text ?? "{}").collections as { name: string }[]).map((c) => c.name);
    };
    expect(await requestContext.run({ client: "box-a" }, listed)).toEqual(["big", "files", "memory"]);
    expect(await requestContext.run({ client: "admin" }, listed)).toEqual(["big", "files", "memory", "vault"]);
    // Over stdio there is no token: a client named stdio, which this rights file does not name.
    expect(await listed()).toEqual([]);
  });

  it("lets each writer write only what it may: the writer one collection, the boxes nothing, the layer writer its layer", async () => {
    const writer = await as("writer");
    const indexed = await writer.call("index_path", { collection: "files", path: join(inbox, "docs", "lease.md") });
    expect(indexed.indexed).toBe(1);
    await alike(writer, "index_path", { collection: "memory", path: join(inbox, "docs") }, { collection: "nosuch", path: join(inbox, "docs") }, [["memory", "nosuch"]]);
    await alike(writer, "remove_source", { collection: "vault", path: "file:/srv/vault/code.md" }, { collection: "nosuch", path: "file:/srv/vault/code.md" }, [["vault", "nosuch"]]);

    // A box reads the collection, so it is told it may not write it.
    const boxA = await as("box-a");
    for (const [tool, args] of [
      ["remove_source", { collection: "memory", path: "notes:fleet/greenhouse.md" }],
      ["index_path", { collection: "memory", path: join(inbox, "docs") }],
      ["import_chunks", { collection: "memory", file: { path: join(inbox, "docs", "lease.md") }, model: "test/embed@r1" }],
    ] as const) {
      const refused = await boxA.raw(tool, args);
      expect(refused.error, tool).toBe(true);
      expect(JSON.parse(refused.text).error.kind, tool).toBe("forbidden");
    }
    expect((await store.document(SYSTEM_SCOPE, "memory", "notes:fleet/greenhouse.md"))?.source).toBe("notes:fleet/greenhouse.md");

    // The layer writer writes the notes collection, but not into a layer it does not see.
    const layerWriter = await as("layer-writer");
    const vector = Buffer.alloc(DIMENSION * 4);
    vector.writeFloatLE(1, 0);
    const lines = [
      { ref: "notes:box-a/new.md", version: "1", meta: { layer: "box-a", path: "new.md", modified: "2026-01-01T00:00:00Z" }, chunks: [{ location: "", body: "A new box-a note.", vector: vector.toString("base64") }] },
      { ref: "notes:box-b/planted.md", version: "1", meta: { layer: "box-b", path: "planted.md", modified: "2026-01-01T00:00:00Z" }, chunks: [{ location: "", body: "Planted.", vector: vector.toString("base64") }] },
    ];
    // Sent inline: the file is not in a folder its rights list.
    const planted = await layerWriter.raw("import_chunks", { collection: "memory", file: inline(lines.map((l) => JSON.stringify(l)).join("\n")), model: "test/embed@r1" });
    expect(planted.error).toBe(true);
    expect(JSON.parse(planted.text).error.message).toMatch(/^line 2: notes:box-b\/planted\.md/u);
    expect(await store.document(SYSTEM_SCOPE, "memory", "notes:box-a/new.md")).toBeUndefined();
    // Nor through a markdown file's frontmatter, nor by removing what it cannot see.
    const indexedFile = await layerWriter.call("index_path", { collection: "memory", path: join(inbox, "docs", "other-layer.md") });
    expect(indexedFile.failed_files[0]).toMatchObject({ source: join(inbox, "docs", "other-layer.md") });
    expect(indexedFile.failed_files[0].error).toMatch(/^forbidden: notes:box-b\/planted\.md/u);
    expect((await layerWriter.call("remove_source", { collection: "memory", path: "notes:box-b/orchard.md" })).documents_removed).toBe(0);
    expect((await store.document(SYSTEM_SCOPE, "memory", "notes:box-b/orchard.md"))?.source).toBe("notes:box-b/orchard.md");
  });

  it("finds a box-a note among 2,000 nearer fleet notes it cannot see: the scope is applied in the index scan", async () => {
    const only = scopeFor(RIGHTS, "box-a-only");
    const hits = await store.nearest(only, { collections: ["big"] }, unit(0), 3);
    expect(hits.map((h) => h.id)).toContain(chunkId(big.a1, "", "The best box-a answer.", 0));
    expect(hits[0]?.id).toBe(chunkId(big.a1, "", "The best box-a answer.", 0));
    // Without the scope the nearest three are fleet notes: the box-a note is found only because the scan kept going.
    const unscoped = await store.nearest(SYSTEM_SCOPE, { collections: ["big"] }, unit(0), 3);
    expect(unscoped.map((h) => h.id)).not.toContain(chunkId(big.a1, "", "The best box-a answer.", 0));

    // The same for similar: the fleet notes are nearer the second box-a note than the best one is.
    const s = await as("box-a-only");
    const found = await s.call("similar", { collection: "big", source: big.a2, candidates: 3 });
    expect(found.results.map((r: { source: string }) => r.source).slice(0, 3)).toContain(big.a1);
    const admin = await as("admin");
    expect((await admin.call("similar", { collection: "big", source: big.a2, candidates: 3 })).results.map((r: { source: string }) => r.source)).not.toContain(big.a1);
  });

  /** One import_chunks line of a note, with a vector the collection takes. */
  const noteLine = (layer: string, path: string, body: string): string => {
    const vector = Buffer.alloc(DIMENSION * 4);
    vector.writeFloatLE(1, 0);
    return JSON.stringify({ ref: `notes:${layer}/${path}`, version: "1", meta: { layer, path, modified: "2026-01-01T00:00:00Z" }, chunks: [{ location: "", body, vector: vector.toString("base64") }] });
  };

  it("lets a writer make sure its collection exists, as a no-op, and keeps making and changing collections an administrator's", async () => {
    const writer = await as("writer");
    const ensured = await writer.raw("create_collection", { name: "files", source_kind: "file" });
    expect(ensured.error, ensured.text).toBe(false);
    // Exactly what an administrator is answered for the same existing collection.
    const admin = await as("admin");
    expect(JSON.parse(ensured.text)).toEqual(await admin.call("create_collection", { name: "files", source_kind: "file" }));
    expect(JSON.parse(ensured.text)).toMatchObject({ created: false, embedding_model: "default", collection: { name: "files", source_kind: "file" } });
    // Another definition, a new name, or a collection it does not write: an administrator's.
    for (const args of [
      { name: "files", source_kind: "file", embedding_provider: "cloudflare" },
      { name: "brand-new", source_kind: "file" },
    ]) {
      const refused = await writer.raw("create_collection", args);
      expect(refused.error, JSON.stringify(args)).toBe(true);
      expect(JSON.parse(refused.text).error.kind).toBe("forbidden");
    }
    expect((await writer.raw("create_collection", { name: "files", source_kind: "notes" })).error).toBe(true);
    expect((await admin.call("list_collections")).collections.map((c: { name: string }) => c.name)).not.toContain("brand-new");
    await alike(writer, "create_collection", { name: "memory", source_kind: "notes" }, { name: "nosuch", source_kind: "notes" }, [["memory", "nosuch"]]);
    // A box reads the notes collection and does not write it: still an administrator's.
    const boxA = await as("box-a");
    expect(JSON.parse((await boxA.raw("create_collection", { name: "memory", source_kind: "notes" })).text).error.kind).toBe("forbidden");
  });

  it("writes only the layers write_layers gives, of those the client sees", async () => {
    const w = await as("box-a-writer");
    const own = await w.call("import_chunks", { collection: "memory", file: inline(noteLine("box-a", "own.md", "Written by box-a's writer.")), model: "test/embed@r1" });
    expect(own.imported).toBe(1);
    expect((await store.document(SYSTEM_SCOPE, "memory", "notes:box-a/own.md"))?.source).toBe("notes:box-a/own.md");
    // The fleet layer it reads, and may not write.
    const fleet = await w.raw("import_chunks", { collection: "memory", file: inline([noteLine("box-a", "two.md", "Fine."), noteLine("fleet", "rule.md", "Not its to write.")].join("\n")), model: "test/embed@r1" });
    expect(fleet.error).toBe(true);
    expect(JSON.parse(fleet.text).error.message).toBe('line 2: notes:fleet/rule.md belongs to a layer that client "box-a-writer" may read but not write (write_layers)');
    expect(await store.document(SYSTEM_SCOPE, "memory", "notes:box-a/two.md")).toBeUndefined();
    // Nor removed: a document of a layer it may not write is not touched.
    expect((await w.call("remove_source", { collection: "memory", path: "notes:fleet/greenhouse.md" })).documents_removed).toBe(0);
    expect((await store.document(SYSTEM_SCOPE, "memory", "notes:fleet/greenhouse.md"))?.source).toBe("notes:fleet/greenhouse.md");
    expect((await w.call("remove_source", { collection: "memory", path: "notes:box-a/own.md" })).documents_removed).toBe(1);
  });

  it("takes a file by path only inside the client's own folders: never another client's upload, never through .., a sibling folder or a link", async () => {
    const mine = join(inbox, "uploads", "box-a");
    const theirs = join(inbox, "uploads", "box-b");
    const sibling = join(inbox, "uploads", "box-a-other");
    for (const dir of [mine, theirs, sibling, join(mine, "docs")]) await mkdir(dir, { recursive: true });
    await writeFile(join(theirs, "secret.jsonl"), noteLine("box-a", "stolen.md", "Box-b's upload, which box-a must not take."));
    await writeFile(join(sibling, "near.jsonl"), noteLine("box-a", "near.md", "A sibling folder's upload."));
    await writeFile(join(theirs, "secret.md"), "# Secret\n\nBox-b's file.");
    await writeFile(join(mine, "docs", "mine.md"), "# Mine\n\nBox-a's own file.");
    await symlink(theirs, join(mine, "through-link"));
    const w = await as("box-a-writer");
    const rule = 'client "box-a-writer" may name a file by its path only inside the folders its rights list (paths); send the file\'s bytes instead (content_base64 with sha256)';
    const refusals = [
      ["import_chunks", { collection: "memory", file: { path: join(theirs, "secret.jsonl") }, model: "test/embed@r1" }],
      ["import_chunks", { collection: "memory", file: { path: `${mine}/../box-b/secret.jsonl` }, model: "test/embed@r1" }],
      ["import_chunks", { collection: "memory", file: { path: join(sibling, "near.jsonl") }, model: "test/embed@r1" }],
      ["import_chunks", { collection: "memory", file: { path: join(theirs, "does-not-exist.jsonl") }, model: "test/embed@r1" }],
      ["import_collection", { collection: "memory", file: { path: join(theirs, "secret.jsonl") } }],
      ["index_path", { collection: "files", path: theirs }],
      ["index_path", { collection: "files", path: join(theirs, "secret.md") }],
      ["index_path", { collection: "files", path: `${mine}/../box-b` }],
      ["index_path", { collection: "files", path: join(mine, "through-link") }],
      ["index_path", { collection: "files", path: join(mine, "through-link", "secret.md") }],
      ["remove_source", { collection: "files", path: theirs }],
    ] as const;
    for (const [tool, args] of refusals) {
      const refused = await w.raw(tool, args);
      expect(refused.error, `${tool} ${JSON.stringify(args)}: ${refused.text}`).toBe(true);
      // The rule, the same whether or not anything is there: no path, nothing of what is there.
      expect(JSON.parse(refused.text).error, `${tool} ${JSON.stringify(args)}`).toMatchObject({ kind: "forbidden", message: rule });
      expect(refused.text).not.toContain("box-b");
    }
    expect(await store.document(SYSTEM_SCOPE, "memory", "notes:box-a/stolen.md")).toBeUndefined();
    expect(await store.document(SYSTEM_SCOPE, "files", `file:${join(theirs, "secret.md")}`)).toBeUndefined();
    // The same bytes sent inline are taken: the rule is about naming files, not about what they hold.
    expect((await w.call("import_chunks", { collection: "memory", file: inline(noteLine("box-a", "inline.md", "Sent inline.")), model: "test/embed@r1" })).imported).toBe(1);
    // Its own folder is indexed, by an absolute path or one with .. that stays inside.
    expect((await w.call("index_path", { collection: "files", path: join(mine, "docs") })).indexed).toBe(1);
    expect((await w.call("index_path", { collection: "files", path: `${mine}/docs/../docs/mine.md`, force: true })).indexed).toBe(1);
    expect((await w.call("remove_source", { collection: "files", path: join(mine, "docs") })).documents_removed).toBe(1);
    // An administrator names any file in the server's folders, as before rights.
    expect((await (await as("admin")).call("index_path", { collection: "files", path: join(theirs, "secret.md") })).indexed).toBe(1);
  });

  it("refuses a write before it takes a write slot: a refused caller never waits behind the writes in hand", async () => {
    const writeSlots = makeWriteSlots(1);
    let release: () => void = () => undefined;
    const held = writeSlots(() => new Promise<void>((resolve) => (release = resolve)));
    const soon = <T>(p: Promise<T>): Promise<T | "waiting"> => Promise.race([p, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 2000))]);
    try {
      const boxA = await as("box-a", { writeSlots });
      const refused = await soon(boxA.raw("import_chunks", { collection: "memory", file: inline(noteLine("box-a", "x.md", "x")), model: "test/embed@r1" }));
      expect(refused).not.toBe("waiting");
      expect(JSON.parse((refused as { text: string }).text).error.kind).toBe("forbidden");
      const outside = await soon((await as("box-a-writer", { writeSlots })).raw("index_path", { collection: "files", path: join(inbox, "docs") }));
      expect(outside).not.toBe("waiting");
      expect(JSON.parse((outside as { text: string }).text).error.kind).toBe("forbidden");
      const missing = await soon(boxA.raw("remove_source", { collection: "vault", path: "file:/srv/vault/code.md" }));
      expect(JSON.parse((missing as { text: string }).text).error.kind).toBe("not_found");
      // A write the rights allow waits its turn.
      const writer = await as("writer", { writeSlots });
      const allowed = writer.raw("index_path", { collection: "files", path: join(inbox, "docs", "lease.md") });
      expect(await soon(allowed)).toBe("waiting");
      release();
      expect((await allowed).error).toBe(false);
    } finally {
      release();
      await held;
    }
  });

  it("tells a client that is not an administrator whether health is good, never the server's configuration", async () => {
    const follower = {
      start: () => undefined,
      stop: async () => undefined,
      status: () => ({
        url: "https://notes.example.org:8443/mcp",
        reconcile_minutes: 30,
        follows: [
          { layer: "box-a", prefix: "", recursive: true, collection: "memory", connected: false, last_error: "fetch https://notes.example.org:8443/mcp failed: token-box-a refused" },
          { layer: "box-b", prefix: "", recursive: true, collection: "memory", connected: true, last_indexed: { source: "notes:box-b/zanzibar.md", at: "2026-01-01T00:00:00Z", lag_ms: 5 } },
        ],
      }),
    };
    const broken = { ...store, status: async () => Promise.reject(new Error("connect ECONNREFUSED 192.0.2.7:5432 as rag_owner")) };
    const over = { follower, store: broken };
    const boxA = await (await as("box-a", over)).raw("health");
    const health = JSON.parse(boxA.text);
    clean(boxA.text);
    for (const secret of [inbox, "notes.example.org", "192.0.2.7", "rag_owner", "token-box-a", "test/embed", "test/rerank", "RAG_", "pdftotext", "eng"]) expect(boxA.text, secret).not.toContain(secret);
    for (const key of ["roots", "language", "embedding_models", "providers", "query_inference"]) expect(health, key).not.toHaveProperty(key);
    expect(health).toMatchObject({ ok: false, rights: "on", database: { ok: false }, rerank: { ok: true } });
    // The extractors this machine lacks, if any, are a problem of their own, in plain words too.
    expect(health.problems.filter((p: string) => !p.startsWith("extractors:"))).toEqual(["database: not answering", "follow (box-a into memory): not connected to the notes server"]);
    expect(health.follow).toEqual({ follows: [{ layer: "box-a", prefix: "", collection: "memory", connected: false }] });
    // The administrator reads all of it.
    const admin = await (await as("admin", over)).raw("health");
    for (const detail of [inbox, "notes.example.org", "192.0.2.7", "test/embed"]) expect(admin.text, detail).toContain(detail);
    expect(JSON.parse(admin.text).roots).toEqual([inbox]);
  });
});

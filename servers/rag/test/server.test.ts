/**
 * The server as a client sees it, through the kit's guard: an in-memory store,
 * a bag-of-words embedder and a word-overlap reranker; no database, no models.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkPolicy, connectInMemory, guard, idempotentWrites, inCall, McpServer } from "@foreverworks/mcp-kit";
import { describe, expect, it } from "vitest";

import { makeQueryInference } from "../src/app/inference.js";
import { accessDeps } from "./accessDeps.js";
import { SYSTEM_SCOPE } from "../src/app/systemScope.js";
import { importChunks } from "../src/app/usecases/importing.js";
import type { Deps, EmbeddingModel, RemoteEmbedder, RemoteReranker, Reranker, Store } from "../src/app/ports.js";
import { asAppError, fail } from "../src/domain/errors.js";
import { NO_USAGE, PROBE_TEXTS } from "../src/domain/provider.js";
import { buildDeps, embeddingModelsFrom, localOnlyFrom, namedOnlyFrom } from "../src/composition.js";
import { makeExtractor } from "../src/infra/extract.js";
import { makeSources } from "../src/infra/sources.js";
import { POLICY } from "../src/mcp/policy.js";
import { ALSO_HOW, registerAll } from "../src/mcp/register.js";
import { fakeEmbed, fakeRerankScore, memoryStore } from "./memoryStore.js";

/** A search with the query alone: `also` is required, and phrasings equal to the query are dropped by the server. */
const alone = (query: string): { query: string; also: string[] } => ({ query, also: [query, query] });

const DOCS: Readonly<Record<string, string>> = {
  "lease/contract.md":
    "# Lease\n\nThe tenant pays the rent by the fifth day of each month.\n\n## Repairs\n\nMajor repairs to the structure and the installations are paid by the landlord in full.",
  "lease/annex.txt": "The heating season starts in October. Water and heating are included in the agreed price.",
  "garden/notes.md": "# Greenhouse\n\nThe greenhouse is watered early in the morning. Mosquitoes do not survive the winter there.",
};

/** A remote provider that embeds as the local fake does (or not), billing a token per word and a neuron per thousand tokens. */
const fakeRemote = (over: Partial<RemoteEmbedder> & { readonly sent?: string[] } = {}): RemoteEmbedder => ({
  provider: "cloudflare",
  model: "@cf/test/embed",
  batch: 3,
  missing: async () => [],
  embed: async (texts) => {
    over.sent?.push(...texts);
    const tokens = texts.reduce((n, t) => n + t.split(/\s+/u).length, 0);
    return { vectors: texts.map((t) => fakeEmbed(t)), usage: { requests: 1, texts: texts.length, tokens, neurons: tokens / 1000 } };
  },
  ...over,
});

/**
 * A second embedding model whose vectors live in another space than the default's (its words are
 * salted), with a prompt for questions; what it was asked to embed, and with which prompt, is kept.
 */
const otherModel = (seen: { texts: string[]; prompts: (string | undefined)[] }, over: Partial<EmbeddingModel> = {}): EmbeddingModel => ({
  name: "other",
  queryPrompt: "query",
  embedder: {
    info: async () => ({ model: "test/other", revision: "r2" }),
    embed: async (texts, options) => {
      if (!(texts.length === 1 && texts[0] === "dimension") && texts !== PROBE_TEXTS) {
        seen.texts.push(...texts);
        seen.prompts.push(options?.prompt);
      }
      return texts.map((t) => fakeEmbed(t.replace(/(\p{L}+)/gu, "$1x")));
    },
  },
  remote: {},
  ...over,
});

const connected = async (
  over: {
    readonly reranker?: Reranker;
    readonly wrapStore?: (store: Store) => Store;
    readonly remote?: RemoteEmbedder;
    readonly models?: (first: EmbeddingModel) => readonly EmbeddingModel[];
    readonly localOnly?: ReadonlySet<string>;
    readonly localOnlyInvalid?: readonly string[];
    readonly namedOnly?: ReadonlySet<string>;
    readonly namedOnlyInvalid?: readonly string[];
    readonly inference?: Deps["inference"];
    readonly inferenceForOptions?: Deps["inferenceForOptions"];
    readonly migration?: Deps["migration"];
  } = {},
) => {
  const inbox = await mkdtemp(join(tmpdir(), "rag-inbox-"));
  for (const [path, text] of Object.entries(DOCS)) {
    await mkdir(join(inbox, path, ".."), { recursive: true });
    await writeFile(join(inbox, path), text);
  }
  const store = memoryStore();
  const embedded: string[] = [];
  const remote = over.remote ?? fakeRemote();
  const first: EmbeddingModel = {
    name: "default",
    embedder: {
      info: async () => ({ model: "test/embed", revision: "r1" }),
      embed: async (texts) => {
        // The one-word probe that learns the dimension, and a provider's probe texts, are not indexed texts.
        if (!(texts.length === 1 && texts[0] === "dimension") && texts !== PROBE_TEXTS) embedded.push(...texts);
        return texts.map((t) => fakeEmbed(t));
      },
    },
    remote: { cloudflare: remote },
  };
  const models = over.models?.(first) ?? [first];
  const deps: Deps = {
    ...accessDeps(),
    localOnly: over.localOnly ?? new Set(),
    localOnlyInvalid: over.localOnlyInvalid ?? [],
    namedOnly: over.namedOnly ?? new Set(),
    namedOnlyInvalid: over.namedOnlyInvalid ?? [],
    inference: over.inference,
    inferenceForOptions: over.inferenceForOptions,
    migration: over.migration,
    store: over.wrapStore === undefined ? store : over.wrapStore(store),
    models: () => models,
    providers: { cloudflare: { missing: remote.missing } },
    reranker: over.reranker ?? {
      info: async () => ({ model: "test/rerank" }),
      rerank: async (query, texts) => {
        // As text-embeddings-inference does past its --max-client-batch-size: the search must send batches.
        if (texts.length > 2) throw new Error(`batch size ${texts.length} > maximum allowed batch size 2`);
        return texts.map((t, index) => ({ index, score: fakeRerankScore(query, t) })).sort((a, b) => b.score - a.score);
      },
    },
    extractor: makeExtractor(),
    sources: makeSources([inbox], { maxBytes: 1024 * 1024 }),
    settings: { language: "eng", embedBatch: 2, rerankBatch: 2, remoteConcurrency: 2 },
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
  const server = new McpServer({ name: "rag", version: "test" });
  registerAll(guard(server, { service: "rag", policy: POLICY, log: () => undefined }), deps);
  const client = await connectInMemory(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(result.content[0]?.text ?? "{}");
  };
  return { call, client, inbox, store, embedded };
};

describe("the tool surface", () => {
  it("lists the same tools, arguments and descriptions as the snapshot, every one classified", async () => {
    const deps = buildDeps({ MCP_FILE_ROOTS: "/srv/rag/inbox", MCP_HTTP_PORT: "1" });
    const server = new McpServer({ name: "rag", version: "test" });
    registerAll(guard(server, { service: "rag", policy: POLICY, log: () => undefined }), deps);
    const client = await connectInMemory(server);
    const { tools } = await client.listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("./tools.snapshot.json");
    expect(() => checkPolicy("rag", (s) => registerAll(s, buildDeps({})), POLICY)).not.toThrow();
    expect(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort()).toEqual(["expand", "export_collection", "health", "list_collections", "list_sources", "read_document", "search", "similar"]);
    // It reads this server's own index and nothing outside it, which the other readers (health, search) do not claim.
    expect(tools.find((t) => t.name === "similar")?.annotations).toEqual({ title: "Find similar documents", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("answers a tool that needs the database with a config error naming the variable, from an empty environment", async () => {
    const server = new McpServer({ name: "rag", version: "test" });
    registerAll(guard(server, { service: "rag", policy: POLICY, log: () => undefined }), buildDeps({}));
    const client = await connectInMemory(server);
    const result = (await client.callTool({ name: "list_collections", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("RAG_DATABASE_URL");
  });
});

describe("index, search, read", () => {
  it("freezes copies, excludes them from default search and refuses mutations", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: "." });
    const snapshot = await s.call("snapshot_collections", { copies: [{ from: "docs", name: "frozen" }] });
    expect(snapshot.snapshots[0].snapshot).toBe(true);
    expect((await s.call("search", { ...alone("repairs") })).results.every((r: { collection: string }) => r.collection === "docs")).toBe(true);
    const before = await s.call("search", { ...alone("repairs"), collections: ["frozen"] });
    await s.call("remove_source", { collection: "docs", path: join(s.inbox, "lease") });
    expect((await s.call("search", { ...alone("repairs"), collections: ["frozen"] })).results).toEqual(before.results);
    expect(await s.call("index_path", { collection: "frozen", path: "." })).toMatchObject({ error: { kind: "input" } });
    expect(await s.call("remove_source", { collection: "frozen", path: join(s.inbox, "lease") })).toMatchObject({ error: { kind: "input" } });
    expect(await s.call("snapshot_collections", { copies: [{ from: "docs", name: "frozen" }] })).toMatchObject({ error: { kind: "input" } });
  });

  it("indexes a folder, finds the passage that answers a paraphrased question first, and reads around it", async () => {
    const s = await connected();
    expect((await s.call("create_collection", { source_kind: "file", name: "docs", description: "test" })).created).toBe(true);
    const indexed = await s.call("index_path", { collection: "docs", path: "." });
    expect(indexed).toMatchObject({ files: 3, indexed: 3, failed: 0, chunks_removed: 0 });
    expect(indexed.chunks_embedded).toBeGreaterThanOrEqual(3);

    const found = await s.call("search", { ...alone("Who pays for major repairs to the building structure?"), limit: 2 });
    expect(found.reranked).toBe(true);
    expect(found.results[0].source).toBe(`file:${join(s.inbox, "lease/contract.md")}`);
    expect(found.results[0].location).toBe("Lease > Repairs");
    expect(found.results[0].text).toContain("paid by the landlord");

    const around = await s.call("expand", { collection: "docs", id: found.results[0].id, before: 1, after: 1 });
    expect(around.chunks.map((c: { location: string }) => c.location)).toEqual(["Lease", "Lease > Repairs"]);
    expect(around.chunks.find((c: { hit?: boolean }) => c.hit)?.id).toBe(found.results[0].id);

    const whole = await s.call("read_document", { collection: "docs", source: join(s.inbox, "lease/contract.md") });
    expect(whole.chunks.map((c: { text: string }) => c.text).join(" ")).toContain("fifth day");

    const scoped = await s.call("search", { ...alone("watered in the morning"), source_prefix: join(s.inbox, "lease/") });
    expect(scoped.results.every((r: { source: string }) => r.source.startsWith(`file:${join(s.inbox, "lease/")}`))).toBe(true);
  });

  it("retrieves each phrasing in `also` as well, and reranks the merged candidates against the query", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: "." });
    const query = "Cine plătește reparațiile capitale?";
    const helped = await s.call("search", { query, also: ["Who pays for major repairs to the structure?", query], limit: 1, candidates: 2 });
    expect(helped.also).toEqual(["Who pays for major repairs to the structure?"]);
    expect(helped.results[0].source).toBe(`file:${join(s.inbox, "lease/contract.md")}`);
    expect((await s.call("search", { ...alone(query), limit: 1 })).also).toBeUndefined();
  });

  it("refuses a search without at least two `also` phrasings, saying what to send", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    const query = "Who pays for major repairs?";
    for (const also of [undefined, [], ["repairs landlord"], ["a", "b", "c", "d", "e"]]) {
      const result = (await s.client.callTool({ name: "search", arguments: also === undefined ? { query } : { query, also } })) as { isError?: boolean; content: { text: string }[] };
      expect(result.isError, JSON.stringify(also)).toBe(true);
      expect(result.content[0]?.text).toContain(ALSO_HOW);
    }
    for (const also of [["repairs landlord", "who pays repairs"], ["a", "b", "c", "d"]]) {
      expect((await s.call("search", { query, also })).results, JSON.stringify(also)).toBeDefined();
    }
  });

  it("re-indexes only what changed, and prunes a file that is gone", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: s.inbox });
    const first = s.embedded.length;
    const again = await s.call("index_path", { collection: "docs", path: s.inbox });
    expect(again).toMatchObject({ indexed: 0, unchanged: 3 });
    expect(s.embedded.length).toBe(first);

    await writeFile(join(s.inbox, "lease/contract.md"), `${DOCS["lease/contract.md"]}\n\n## Keys\n\nThe tenant returns both keys at the end.`);
    await writeFile(join(s.inbox, "garden/notes.md"), "");
    const { rm } = await import("node:fs/promises");
    await rm(join(s.inbox, "lease/annex.txt"));
    const changed = await s.call("index_path", { collection: "docs", path: s.inbox, prune: true });
    expect(changed).toMatchObject({ files: 2, indexed: 1, skipped: 1, sources_pruned: 1 });
    expect(s.embedded.slice(first)).toEqual(["The tenant returns both keys at the end."]);
    expect(changed.chunks_kept).toBe(2);

    // The emptied file keeps its place with no chunks: nothing of it is found, and it is not read again.
    const listed = await s.call("list_sources", { collection: "docs" });
    expect(listed.sources.map((x: { source: string; chunks: number }) => [x.source, x.chunks])).toEqual([
      [`file:${join(s.inbox, "garden/notes.md")}`, 0],
      [`file:${join(s.inbox, "lease/contract.md")}`, 3],
    ]);
    expect(s.store.rows().some((r) => r.source.endsWith("garden/notes.md"))).toBe(false);
    expect(await s.call("index_path", { collection: "docs", path: s.inbox })).toMatchObject({ unchanged: 2, skipped: 0 });
    expect((await s.call("remove_source", { collection: "docs", path: join(s.inbox, "lease") })).documents_removed).toBe(1);
  });

  it("prunes only the folder's own files when not recursive, and never a dot-named path", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await writeFile(join(s.inbox, "top.md"), "# Top\n\nA file at the top of the folder, about the boiler service.");
    await mkdir(join(s.inbox, ".drafts"));
    await writeFile(join(s.inbox, ".drafts/plan.md"), "# Plan\n\nA draft indexed by its own path, about the move.");
    await s.call("index_path", { collection: "docs", path: s.inbox });
    await s.call("index_path", { collection: "docs", path: join(s.inbox, ".drafts/plan.md") });
    expect((await s.call("list_sources", { collection: "docs" })).total).toBe(5);
    const { rm } = await import("node:fs/promises");
    await rm(join(s.inbox, "top.md"));
    const pruned = await s.call("index_path", { collection: "docs", path: s.inbox, recursive: false, prune: true });
    expect(pruned).toMatchObject({ files: 0, sources_pruned: 1 });
    expect((await s.call("list_sources", { collection: "docs" })).total).toBe(4);
    expect(await s.call("index_path", { collection: "docs", path: s.inbox, prune: true })).toMatchObject({ unchanged: 3, sources_pruned: 0 });
  });

  it("goes on past max_files when called again, and counts files it does not read without stopping on them", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await writeFile(join(s.inbox, "garden/photo.heic"), "not read");
    const calls = [];
    for (let i = 0; i < 3; i += 1) calls.push(await s.call("index_path", { collection: "docs", path: s.inbox, max_files: 1 }));
    expect(calls.map((c) => [c.indexed, c.unchanged, c.more === true])).toEqual([
      [1, 0, true],
      [1, 1, true],
      [1, 2, false],
    ]);
    expect(calls[0]).toMatchObject({ files: 3, not_readable: 1 });
  });

  it("embeds again the chunks another call removed between reading and saving, so none is lost", async () => {
    let race = false;
    const s = await connected({
      wrapStore: (store) => ({
        ...store,
        chunkIds: async (scope, collection, source) => {
          const ids = await store.chunkIds(scope, collection, source);
          if (race) {
            race = false;
            await store.removeSources(scope, collection, source);
          }
          return ids;
        },
      }),
    });
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: s.inbox });
    const contract = join(s.inbox, "lease/contract.md");
    await writeFile(contract, `${DOCS["lease/contract.md"]}\n\n## Keys\n\nThe tenant returns both keys at the end.`);
    race = true;
    const out = await s.call("index_path", { collection: "docs", path: contract });
    expect(out).toMatchObject({ indexed: 1, failed: 0 });
    expect(s.store.rows().filter((r) => r.source === `file:${contract}`)).toHaveLength(3);
    expect((await s.call("read_document", { collection: "docs", source: contract })).chunks).toHaveLength(3);
  });

  it("reads unchanged files again when the language changes, keeping every embedding", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: s.inbox, language: "eng" });
    expect(await s.call("index_path", { collection: "docs", path: s.inbox, language: "ron" })).toMatchObject({ indexed: 3, chunks_embedded: 0, chunks_removed: 0 });
    expect(await s.call("index_path", { collection: "docs", path: s.inbox, language: "ron" })).toMatchObject({ unchanged: 3 });
  });

  it("indexes a UTF-16 text file and drops NUL characters instead of failing the call", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await writeFile(join(s.inbox, "export.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Invoice total for the boiler repair.", "utf16le")]));
    await writeFile(join(s.inbox, "nul.txt"), "Meter reading\u0000 taken in January.");
    const out = await s.call("index_path", { collection: "docs", path: s.inbox });
    expect(out).toMatchObject({ indexed: 5, failed: 0 });
    expect(s.store.rows().some((r) => r.body.includes("\u0000"))).toBe(false);
    expect((await s.call("search", { ...alone("boiler repair invoice"), rerank: false })).results[0].source).toBe(`file:${join(s.inbox, "export.txt")}`);
  });

  it("removes a folder given with extra slashes, and refuses to empty the collection that way", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: s.inbox });
    expect((await s.call("remove_source", { collection: "docs", path: `${s.inbox}//lease/./` })).documents_removed).toBe(2);
    const all = await s.call("remove_source", { collection: "docs", path: "/" });
    expect(all.error.message).toContain("drop_collection");
  });

  it("leaves the index as it was when a write is repeated", async () => {
    const s = await connected();
    expect(idempotentWrites(POLICY)).toEqual(["create_collection", "import_chunks", "import_collection", "index_path", "remove_source"]);
    for (let i = 0; i < 2; i += 1) {
      await s.call("create_collection", { source_kind: "file", name: "docs", description: "same" });
      await s.call("index_path", { collection: "docs", path: s.inbox });
    }
    const rows = s.store.rows().length;
    expect((await s.call("list_sources", { collection: "docs" })).total).toBe(3);
    expect((await s.call("remove_source", { collection: "docs", path: join(s.inbox, "garden") })).documents_removed).toBe(1);
    expect((await s.call("remove_source", { collection: "docs", path: join(s.inbox, "garden") })).documents_removed).toBe(0);
    expect(s.store.rows().length).toBeLessThan(rows);
  });

  it("refuses a path outside its roots and passes over links", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await symlink("/etc", join(s.inbox, "etc-link"));
    const out = await s.call("index_path", { collection: "docs", path: "/etc/hostname" });
    expect(out.error.kind).toBe("input");
    expect(out.error.message).toContain("outside the folders");
    const walked = await s.call("index_path", { collection: "docs", path: s.inbox });
    expect(walked.links_not_followed).toBe(1);
  });

  it.skipIf(process.getuid?.() === 0)("reports a file it may not open with the reason and its system code, and indexes the rest", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    const locked = join(s.inbox, "lease/locked.md");
    await writeFile(locked, "# Locked\n\nA file whose owner did not let this server read it.");
    await chmod(locked, 0o000);
    const out = await s.call("index_path", { collection: "docs", path: s.inbox });
    expect(out).toMatchObject({ files: 4, indexed: 3, failed: 1 });
    expect(out.failed_files).toEqual([{ status: "failed", source: locked, error: expect.stringContaining("EACCES") }]);
    expect(out.failed_files[0].error).toBe(`unreadable: ${locked} cannot be opened by this server (EACCES)`);
    expect(JSON.stringify(out)).not.toContain("[object Object]");
  });

  it("keeps the fused order and says why when the reranker fails", async () => {
    const s = await connected({
      reranker: { info: async () => ({ model: "x" }), rerank: async () => Promise.reject(new Error("connection refused")) },
    });
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: s.inbox });
    const found = await s.call("search", { ...alone("heating season October") });
    expect(found.reranked).toBe(false);
    expect(found.note).toContain("connection refused");
    expect(found.results[0].source).toBe(`file:${join(s.inbox, "lease/annex.txt")}`);
  });

  it("drops a collection with everything in it, and says what went", async () => {
    const s = await connected();
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: s.inbox });
    const dropped = await s.call("drop_collection", { name: "docs" });
    expect(dropped).toMatchObject({ dropped: "docs", documents: 3 });
    expect((await s.call("list_collections")).count).toBe(0);
    expect(s.store.rows()).toHaveLength(0);
  });

  it("indexes a collection set to a remote provider there, reports what it cost, and still embeds questions locally", async () => {
    const sent: string[] = [];
    const s = await connected({ remote: fakeRemote({ sent }) });
    const made = await s.call("create_collection", { source_kind: "file", name: "docs", embedding_provider: "cloudflare" });
    expect(made.collection).toMatchObject({ provider: "cloudflare", provider_model: "@cf/test/embed", model: "test/embed@r1", provider_probe: { agrees: true, min_cosine: 1, texts: PROBE_TEXTS.length } });
    const indexed = await s.call("index_path", { collection: "docs", path: s.inbox });
    expect(indexed.indexed).toBe(3);
    // Every chunk went to the provider, none to the local endpoint; batches of its size (3).
    expect(s.embedded).toEqual([]);
    expect(sent.filter((t) => !PROBE_TEXTS.includes(t))).toHaveLength(indexed.chunks_embedded);
    expect(indexed.embedding).toMatchObject({ provider: "cloudflare", model: "@cf/test/embed", texts: indexed.chunks_embedded });
    expect(indexed.embedding.tokens).toBeGreaterThan(0);
    expect(indexed.embedding.neurons).toBeCloseTo(indexed.embedding.tokens / 1000, 6);
    const listed = (await s.call("list_collections")).collections[0];
    expect(listed).toMatchObject({ spent_tokens: indexed.embedding.tokens, chunks: indexed.chunks_embedded });
    const found = await s.call("search", { ...alone("Who pays for major repairs to the structure?"), limit: 1 });
    expect(found.results[0]?.source).toMatch(/contract\.md$/u);
    expect(s.embedded).toEqual(["Who pays for major repairs to the structure?"]);
  });

  it("refuses a remote provider that does not embed as the local endpoint, and one that is not configured", async () => {
    const odd = await connected({ remote: fakeRemote({ embed: async (texts) => ({ vectors: texts.map((t) => fakeEmbed(`${t} skew skew skew`)), usage: { requests: 1, texts: texts.length, tokens: 1, neurons: 0 } }) }) });
    const refused = await odd.call("create_collection", { source_kind: "file", name: "docs", embedding_provider: "cloudflare" });
    expect(refused.error).toMatchObject({ kind: "mismatch" });
    expect(refused.error.message).toMatch(/probe cosine 0\.\d+/u);
    expect((await odd.call("list_collections")).count).toBe(0);
    const bare = await connected({ remote: fakeRemote({ missing: async () => ["RAG_CLOUDFLARE_ACCOUNT_ID", "RAG_CLOUDFLARE_API_TOKEN_FILE"] }) });
    const unset = await bare.call("create_collection", { source_kind: "file", name: "docs", embedding_provider: "cloudflare" });
    expect(unset.error).toMatchObject({ kind: "config", variable: "RAG_CLOUDFLARE_ACCOUNT_ID" });
    const health = await bare.call("health");
    expect(health.providers).toEqual({ cloudflare: { configured: false, missing: ["RAG_CLOUDFLARE_ACCOUNT_ID", "RAG_CLOUDFLARE_API_TOKEN_FILE"] } });
    expect(health.embedding_models).toEqual([{ name: "default", ok: true, model: "test/embed@r1", dimension: 64, remote: { cloudflare: "@cf/test/embed" } }]);
  });

  it("moves a collection between providers without embedding again what it holds", async () => {
    const sent: string[] = [];
    const s = await connected({ remote: fakeRemote({ sent }) });
    await s.call("create_collection", { source_kind: "file", name: "docs", description: "kept" });
    const first = await s.call("index_path", { collection: "docs", path: s.inbox, max_files: 1 });
    expect(first.embedding).toEqual({ embedding_model: "default", provider: "local", model: "test/embed@r1", requests: expect.any(Number), texts: first.chunks_embedded });
    const moved = await s.call("create_collection", { source_kind: "file", name: "docs", embedding_provider: "cloudflare" });
    expect(moved).toMatchObject({ created: false, switched: { from: "local", to: "cloudflare" }, collection: { description: "kept", provider: "cloudflare" } });
    const rest = await s.call("index_path", { collection: "docs", path: s.inbox });
    expect(rest).toMatchObject({ indexed: 2, unchanged: 1 });
    expect(sent.filter((t) => !PROBE_TEXTS.includes(t))).toHaveLength(rest.chunks_embedded);
    // Unnamed, the provider stays; named again, it goes back with no probe.
    expect((await s.call("create_collection", { source_kind: "file", name: "docs" })).collection.provider).toBe("cloudflare");
    const back = await s.call("create_collection", { source_kind: "file", name: "docs", embedding_provider: "local" });
    expect(back.collection).toMatchObject({ provider: "local", provider_model: "test/embed@r1" });
    expect(back.collection.provider_probe).toBeUndefined();
  });

  it("stops at a spent quota, keeping what was saved and what it cost", async () => {
    let calls = 0;
    const s = await connected({
      remote: fakeRemote({
        embed: async (texts) => {
          calls += 1;
          // The probe and the first file pass; then the daily allocation is gone.
          if (calls > 2) return fail({ kind: "provider", provider: "cloudflare", reason: "quota", status: 429, message: "daily free allocation spent" });
          return { vectors: texts.map((t) => fakeEmbed(t)), usage: { requests: 1, texts: texts.length, tokens: 10, neurons: 0.01 } };
        },
        batch: 50,
      }),
    });
    await s.call("create_collection", { source_kind: "file", name: "docs", embedding_provider: "cloudflare" });
    const stopped = await s.call("index_path", { collection: "docs", path: s.inbox });
    expect(stopped.error).toMatchObject({ kind: "provider", reason: "quota" });
    const listed = (await s.call("list_collections")).collections[0];
    expect(listed).toMatchObject({ documents: 1, spent_tokens: 10, spent_neurons: 0.01 });
  });

  it("indexes several files at once at a remote provider, never more than max_files in a call", async () => {
    let inFlight = 0;
    let most = 0;
    const s = await connected({
      remote: fakeRemote({
        embed: async (texts) => {
          inFlight += 1;
          most = Math.max(most, inFlight);
          await new Promise((r) => setTimeout(r, 20));
          inFlight -= 1;
          return { vectors: texts.map((t) => fakeEmbed(t)), usage: { requests: 1, texts: texts.length, tokens: 1, neurons: 0 } };
        },
      }),
    });
    await s.call("create_collection", { source_kind: "file", name: "docs", embedding_provider: "cloudflare" });
    const first = await s.call("index_path", { collection: "docs", path: s.inbox, max_files: 2 });
    expect(first).toMatchObject({ indexed: 2, more: true });
    expect(most).toBe(2);
    const rest = await s.call("index_path", { collection: "docs", path: s.inbox });
    expect(rest).toMatchObject({ indexed: 1, unchanged: 2, failed: 0 });
    expect(rest.more).toBeUndefined();
  });

  it("searches with the vector half alone when the full-text half runs past its time bound", async () => {
    const s = await connected({
      wrapStore: (store) => ({ ...store, matching: async () => fail({ kind: "database", code: "57014", message: "canceling statement due to statement timeout" }) }),
    });
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: s.inbox });
    const found = await s.call("search", { ...alone("Who pays for major repairs to the structure?"), limit: 1 });
    expect(found.results[0]?.source).toMatch(/contract\.md$/u);
    expect(found.note).toMatch(/full-text half ran past its time bound/u);
  });
});

describe("similar", () => {
  const PRICING = "# Pricing\n\nThe standard plan costs ten dollars per month and includes email support.\n\n## Billing\n\nAnnual billing gives two months free of charge.";
  const DRAFT = `${PRICING}\n\n## Discounts\n\nStudents and teachers receive a discount on every plan.`;
  const sections = (count: number, tag: string) =>
    Array.from({ length: count }, (_, i) => `# ${tag} ${i}\n\nSection ${i} says something about topic${i} and subject${i}.`).join("\n\n");

  const withNotes = async (files: Readonly<Record<string, string>>) => {
    const s = await connected();
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(s.inbox, path, ".."), { recursive: true });
      await writeFile(join(s.inbox, path), text);
    }
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: s.inbox });
    return s;
  };

  it("finds an identical copy first with score 1, then the draft that says more, and the unrelated documents after, never the source", async () => {
    const s = await withNotes({ "notes/pricing.md": PRICING, "notes/pricing-copy.md": PRICING, "notes/pricing-draft.md": DRAFT });
    const source = join(s.inbox, "notes/pricing.md");
    const found = await s.call("similar", { collection: "docs", source });
    expect(found).toMatchObject({ collection: "docs", source: `file:${source}`, ref: `file:${source}`, source_kind: "file", chunks: 2, compared: 2, sampled: false });
    const names = found.results.map((r: { source: string }) => r.source.slice(`file:${s.inbox}/`.length));
    expect(names.slice(0, 2)).toEqual(["notes/pricing-copy.md", "notes/pricing-draft.md"]);
    expect(names).not.toContain("notes/pricing.md");
    expect(found.results[0]).toMatchObject({ score: 1, forward: 1, backward: 1, chunks: 2, sampled: false });
    const [copy, draft, ...rest] = found.results as { score: number; forward: number; backward: number; chunks: number }[];
    // The draft says everything the note says (forward 1) and one thing more, which the note does not (backward below 1).
    expect(draft).toMatchObject({ forward: 1, chunks: 3 });
    expect(draft?.backward).toBeLessThan(1);
    expect(draft?.score).toBeGreaterThan(0.8);
    expect(draft?.score).toBeLessThan(1);
    expect(rest.length).toBeGreaterThan(0);
    for (const unrelated of rest) expect(unrelated.score).toBeLessThan(draft?.score ?? 0);
    const scores = found.results.map((r: { score: number }) => r.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(copy?.score).toBe(1);

    // The closest pair names a chunk on each side, which expand reads.
    const best = found.results[0].best;
    expect(best).toMatchObject({ value: 1, location: "Pricing", source_location: "Pricing" });
    const theirs = await s.call("expand", { collection: "docs", id: best.chunk, before: 0, after: 0 });
    const mine = await s.call("expand", { collection: "docs", id: best.source_chunk, before: 0, after: 0 });
    expect([theirs.source, mine.source]).toEqual([`file:${join(s.inbox, "notes/pricing-copy.md")}`, `file:${source}`]);
    expect(theirs.chunks[0].text).toBe(mine.chunks[0].text);
  });

  it("scores a pair the same from either side, and keeps the best `limit` at or above `min_score`", async () => {
    const s = await withNotes({ "notes/pricing.md": PRICING, "notes/pricing-copy.md": PRICING, "notes/pricing-draft.md": DRAFT });
    const forward = await s.call("similar", { collection: "docs", source: join(s.inbox, "notes/pricing.md") });
    const backward = await s.call("similar", { collection: "docs", source: join(s.inbox, "notes/pricing-draft.md") });
    const draft = forward.results.find((r: { source: string }) => r.source.endsWith("pricing-draft.md"));
    const note = backward.results.find((r: { source: string }) => r.source.endsWith("notes/pricing.md"));
    expect(draft.score).toBe(note.score);
    expect([draft.forward, draft.backward]).toEqual([note.backward, note.forward]);

    expect((await s.call("similar", { collection: "docs", source: join(s.inbox, "notes/pricing.md"), limit: 1 })).results).toHaveLength(1);
    const high = await s.call("similar", { collection: "docs", source: join(s.inbox, "notes/pricing.md"), min_score: draft.score });
    expect(high.results.map((r: { source: string }) => r.source.slice(`file:${s.inbox}/`.length))).toEqual(["notes/pricing-copy.md", "notes/pricing-draft.md"]);
    const exact = await s.call("similar", { collection: "docs", source: join(s.inbox, "notes/pricing.md"), min_score: 1 });
    expect(exact.results.map((r: { score: number }) => r.score)).toEqual([1]);
    // One nearest chunk per compared chunk finds at most as many documents as the source has chunks.
    expect((await s.call("similar", { collection: "docs", source: join(s.inbox, "notes/pricing.md"), candidates: 1 })).results.length).toBeLessThanOrEqual(2);
  });

  it("says when a long document was compared by a sample of its chunks", async () => {
    const s = await withNotes({ "long/one.md": sections(70, "Part"), "long/two.md": sections(70, "Part"), "long/short.md": sections(3, "Part") });
    const found = await s.call("similar", { collection: "docs", source: join(s.inbox, "long/one.md") });
    expect(found).toMatchObject({ chunks: 70, compared: 64, sampled: true });
    expect(found.results[0]).toMatchObject({ source: `file:${join(s.inbox, "long/two.md")}`, score: 1, chunks: 70, sampled: true });
    // The source is whole here; the long document is a result, and its entry says it was sampled.
    const short = await s.call("similar", { collection: "docs", source: join(s.inbox, "long/short.md") });
    expect(short).toMatchObject({ chunks: 3, compared: 3, sampled: false });
    expect(short.results.find((r: { source: string }) => r.source === `file:${join(s.inbox, "long/one.md")}`)).toMatchObject({ chunks: 70, sampled: true });
  });

  it("answers a document with no chunks with no results", async () => {
    const s = await withNotes({ "notes/pricing.md": PRICING });
    const blank = join(s.inbox, "notes/blank.md");
    await writeFile(blank, PRICING);
    await s.call("index_path", { collection: "docs", path: blank });
    await writeFile(blank, "");
    await s.call("index_path", { collection: "docs", path: blank });
    expect(await s.call("similar", { collection: "docs", source: blank })).toMatchObject({ collection: "docs", source: `file:${blank}`, ref: `file:${blank}`, source_kind: "file", chunks: 0, compared: 0, sampled: false, results: [] });
  });

  it("reports a collection that does not exist as search does, and a source that is not indexed with a hint to list_sources", async () => {
    const s = await withNotes({ "notes/pricing.md": PRICING });
    const source = join(s.inbox, "notes/pricing.md");
    const nothing = await s.call("similar", { collection: "nope", source });
    expect(nothing.error).toMatchObject({ kind: "not_found" });
    expect(nothing.error.message).toBe((await s.call("search", { ...alone("price"), collections: ["nope"] })).error.message);
    const missing = await s.call("similar", { collection: "docs", source: "/data/notes/missing.md" });
    expect(missing.error).toMatchObject({ kind: "not_found" });
    expect(missing.error.message).toContain('"/data/notes/missing.md" is not indexed in collection "docs"');
    expect(missing.error.message).toContain("list_sources");
  });

  it("refuses a limit, a score or a number of candidates outside what the schema allows", async () => {
    const s = await withNotes({ "notes/pricing.md": PRICING });
    const source = join(s.inbox, "notes/pricing.md");
    for (const bad of [{ limit: 0 }, { limit: 51 }, { min_score: -0.1 }, { min_score: 1.1 }, { candidates: 0 }, { candidates: 51 }, { limit: 1.5 }]) {
      const result = (await s.client.callTool({ name: "similar", arguments: { collection: "docs", source, ...bad } })) as { isError?: boolean };
      expect(result.isError, JSON.stringify(bad)).toBe(true);
    }
  });
});

describe("several embedding models", () => {
  it("keeps each collection with the model that built it, and searches each with its own", async () => {
    const seen = { texts: [] as string[], prompts: [] as (string | undefined)[] };
    const s = await connected({ models: (first) => [first, otherModel(seen)] });
    expect((await s.call("create_collection", { source_kind: "file", name: "docs" })).embedding_model).toBe("default");
    const made = await s.call("create_collection", { source_kind: "file", name: "salted", embedding_model: "other" });
    expect(made).toMatchObject({ created: true, embedding_model: "other", collection: { model: "test/other@r2", provider: "local" } });
    await s.call("index_path", { collection: "docs", path: s.inbox });
    const before = s.embedded.length;
    const salted = await s.call("index_path", { collection: "salted", path: s.inbox });
    expect(salted.embedding).toMatchObject({ embedding_model: "other", model: "test/other@r2" });
    // The second collection's chunks went to its model alone, and documents get no prompt.
    expect(s.embedded.length).toBe(before);
    expect(seen.texts).toHaveLength(salted.chunks_embedded);
    expect(seen.prompts.every((p) => p === undefined)).toBe(true);

    seen.texts.length = 0;
    seen.prompts.length = 0;
    const question = "Who pays for major repairs to the structure?";
    const found = await s.call("search", { ...alone(question), limit: 4 });
    expect(found.embedding_models).toEqual([
      { name: "default", collections: ["docs"] },
      { name: "other", collections: ["salted"] },
    ]);
    // Once per model, the second with its prompt; each collection's best answer is found by its own model.
    expect(s.embedded.slice(before)).toEqual([question]);
    expect([seen.texts, seen.prompts]).toEqual([[question], ["query"]]);
    const firstOf = (collection: string) => found.results.find((r: { collection: string }) => r.collection === collection);
    expect(firstOf("docs")?.source).toMatch(/contract\.md$/u);
    expect(firstOf("salted")?.source).toMatch(/contract\.md$/u);
    expect(firstOf("salted")?.scores.vector_rank).toBe(1);
    // A search of one collection embeds the question with its model alone.
    const embeddedBefore = s.embedded.length;
    expect((await s.call("search", { ...alone(question), collections: ["salted"], limit: 1 })).results[0].source).toMatch(/contract\.md$/u);
    expect([s.embedded.length, seen.texts.length]).toEqual([embeddedBefore, 2]);
  });

  it("refuses to change a collection's model, an unknown model, and a remote provider a model has no counterpart at", async () => {
    const s = await connected({ models: (first) => [first, otherModel({ texts: [], prompts: [] })] });
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    const moved = await s.call("create_collection", { source_kind: "file", name: "docs", embedding_model: "other" });
    expect(moved.error).toMatchObject({ kind: "input" });
    expect(moved.error.message).toContain("a collection keeps its model");
    expect((await s.call("create_collection", { source_kind: "file", name: "docs", embedding_model: "default" })).created).toBe(false);
    const unknown = await s.call("create_collection", { source_kind: "file", name: "more", embedding_model: "nope" });
    expect(unknown.error.message).toContain("default, other");
    const remote = await s.call("create_collection", { source_kind: "file", name: "more", embedding_model: "other", embedding_provider: "cloudflare" });
    expect(remote.error).toMatchObject({ kind: "config", variable: "RAG_EMBED_MODELS" });
  });

  it("refuses a collection no endpoint serves the model of any more, naming what they serve", async () => {
    let revision = "r1";
    const s = await connected({ models: (first) => [{ ...first, embedder: { ...first.embedder, info: async () => ({ model: "test/embed", revision }) } }] });
    await s.call("create_collection", { source_kind: "file", name: "docs" });
    await s.call("index_path", { collection: "docs", path: s.inbox });
    revision = "r9";
    const found = await s.call("search", { ...alone("heating season") });
    expect(found.error).toMatchObject({ kind: "mismatch" });
    expect(found.error.message).toContain("default: test/embed@r9");
    expect((await s.call("index_path", { collection: "docs", path: s.inbox, force: true })).error).toMatchObject({ kind: "mismatch" });
  });

  it("lists every model in health, the default first, and fails health when one does not answer", async () => {
    const s = await connected({
      models: (first) => [first, otherModel({ texts: [], prompts: [] }, { embedder: { info: async () => fail({ kind: "model", endpoint: "embed", message: "http://x did not answer" }), embed: async () => [] } })],
    });
    const health = await s.call("health");
    expect(health.ok).toBe(false);
    expect(health.embed).toMatchObject({ name: "default", ok: true, model: "test/embed@r1" });
    expect(health.embedding_models[1]).toMatchObject({ name: "other", ok: false, query_prompt: "query", remote: {} });
    // Only the models' problems: the host's own tools (pdftotext, ocrmypdf...) may be missing too, as on CI's runners.
    expect(health.problems.filter((p: string) => p.startsWith("embed"))).toEqual([expect.stringContaining("embed (other): model: http://x did not answer")]);
  });
});

describe("embedding settings", () => {
  const names = (env: NodeJS.ProcessEnv) => embeddingModelsFrom(env)().map((m) => [m.name, m.queryPrompt, m.remote.cloudflare?.model, m.remote.cloudflare?.batch]);
  const failure = (env: NodeJS.ProcessEnv) => {
    try {
      embeddingModelsFrom(env)();
      return undefined;
    } catch (thrown) {
      return asAppError(thrown);
    }
  };

  it("takes RAG_EMBED_URL as the default and RAG_EMBED_MODELS as more models by name", () => {
    expect(names({ RAG_EMBED_URL: "http://a" })).toEqual([["default", undefined, "@cf/baai/bge-m3", 64]]);
    const more = JSON.stringify({ "qwen3-0.6b": { url: "http://b", query_prompt: "query", cloudflare_model: "@cf/qwen/qwen3-embedding-0.6b", cloudflare_batch: 32 }, plain: { url: "http://c" } });
    expect(names({ RAG_EMBED_URL: "http://a", RAG_EMBED_NAME: "bge-m3", RAG_EMBED_QUERY_PROMPT: "q", RAG_CLOUDFLARE_BATCH: "50", RAG_EMBED_MODELS: more })).toEqual([
      ["bge-m3", "q", "@cf/baai/bge-m3", 50],
      ["qwen3-0.6b", "query", "@cf/qwen/qwen3-embedding-0.6b", 32],
      ["plain", undefined, undefined, undefined],
    ]);
    // Without RAG_EMBED_URL the first named model is the default.
    expect(names({ RAG_EMBED_MODELS: more })[0]?.[0]).toBe("qwen3-0.6b");
  });

  it("answers a configuration error naming the setting that cannot be read", () => {
    expect(failure({})).toMatchObject({ kind: "config", variable: "RAG_EMBED_URL" });
    expect(failure({ RAG_EMBED_URL: "http://a", RAG_EMBED_MODELS: "{not json" })).toMatchObject({ kind: "config", variable: "RAG_EMBED_MODELS" });
    expect(failure({ RAG_EMBED_MODELS: JSON.stringify({ Big: { url: "http://b" } }) })?.message).toContain("lowercase");
    expect(failure({ RAG_EMBED_MODELS: JSON.stringify({ b: { url: "http://b", prefix: "x" } }) })).toMatchObject({ variable: "RAG_EMBED_MODELS" });
    expect(failure({ RAG_EMBED_URL: "http://a", RAG_EMBED_MODELS: JSON.stringify({ default: { url: "http://b" } }) })?.message).toContain("RAG_EMBED_NAME");
    expect(failure({ RAG_EMBED_URL: "http://a", RAG_EMBED_NAME: "Bad Name" })).toMatchObject({ variable: "RAG_EMBED_NAME" });
  });
});

/** Query inference at a remote provider that answers as the local fakes do, keeping every request it was sent. */
const remoteQueryInference = () => {
  const seen = { embed: [] as (readonly string[])[], rerank: [] as (readonly string[])[] };
  const embedder = fakeRemote({
    embed: async (texts) => {
      seen.embed.push(texts);
      return { vectors: texts.map((t) => fakeEmbed(t)), usage: NO_USAGE };
    },
  });
  const remoteReranker: RemoteReranker = {
    model: "@cf/test/rerank",
    rerank: async (query, texts) => {
      seen.rerank.push(texts);
      return { scores: texts.map((t, index) => ({ index, score: fakeRerankScore(query, t) })), usage: NO_USAGE };
    },
  };
  const localReranker: Reranker = { info: async () => ({ model: "test/rerank" }), rerank: async (query, texts) => texts.map((t, index) => ({ index, score: fakeRerankScore(query, t) })).sort((a, b) => b.score - a.score) };
  const make = (timeoutMs = 2000) => makeQueryInference({ provider: "cloudflare", remote: () => embedder, remoteReranker, localReranker, batch: 2, timeoutMs });
  return { seen, inference: make(), inferenceForOptions: (options: { readonly timeoutMs?: number | undefined }) => make(options.timeoutMs) };
};

describe("local-only collections", () => {
  const QUESTION = "Who pays for major repairs to the building structure?";

  /** A local-only "journal" and a regular "docs", both holding the same files, with a remote query provider configured. */
  const withRemote = async (over: { readonly localOnly?: ReadonlySet<string> } = {}) => {
    const remote = remoteQueryInference();
    const s = await connected({ localOnly: over.localOnly ?? new Set(["journal"]), inference: remote.inference, inferenceForOptions: remote.inferenceForOptions });
    for (const name of ["journal", "docs"]) {
      await s.call("create_collection", { source_kind: "file", name });
      await s.call("index_path", { collection: name, path: "." });
    }
    return { ...s, seen: remote.seen };
  };

  it("keeps the questions and passages of a local-only collection off the remote provider, whatever the call asks", async () => {
    const s = await withRemote();
    const asks = [{}, { reranker_model: "@cf/cloudflare/clef-flash" }, { inference_timeout_ms: 5000 }, { reranker_model: "@cf/cloudflare/clef", inference_timeout_ms: 1 }];
    for (const options of asks) {
      const found = await s.call("search", { ...alone(QUESTION), collections: ["journal"], ...options });
      expect(found).toMatchObject({ collections: ["journal"], local_only: ["journal"], reranked: true });
      expect(found.inference).toBeUndefined();
      expect(found.results[0].text).toContain("paid by the landlord");
    }
    expect(s.seen).toEqual({ embed: [], rerank: [] });
    // A scope that mixes it with a regular collection runs entirely local, the regular one's passages included.
    const mixed = await s.call("search", { ...alone(QUESTION), collections: ["docs", "journal"], also: ["landlord repairs", "repairs paid by the landlord"], limit: 10 });
    expect(mixed).toMatchObject({ collections: ["docs", "journal"], local_only: ["journal"], reranked: true });
    expect(new Set(mixed.results.map((r: { collection: string }) => r.collection))).toEqual(new Set(["docs", "journal"]));
    expect(mixed.inference).toBeUndefined();
    expect(s.seen).toEqual({ embed: [], rerank: [] });
    // The stubs are live: a regular collection alone does reach the remote provider.
    const regular = await s.call("search", { ...alone(QUESTION), collections: ["docs"] });
    expect(regular.local_only).toBeUndefined();
    expect(regular.inference.map((i: { provider: string }) => i.provider)).toEqual(["cloudflare", "cloudflare"]);
    expect(s.seen.embed.length).toBeGreaterThan(0);
    expect(s.seen.rerank.length).toBeGreaterThan(0);
  });

  it("leaves local-only collections out of a search that names none, and searches them when named", async () => {
    const s = await withRemote();
    const byDefault = await s.call("search", { ...alone(QUESTION), limit: 10 });
    expect(byDefault.collections).toEqual(["docs"]);
    expect(byDefault.local_only).toBeUndefined();
    expect(byDefault.results.every((r: { collection: string }) => r.collection === "docs")).toBe(true);
    expect((await s.call("search", { ...alone(QUESTION), collections: [] })).collections).toEqual(["docs"]);
    expect((await s.call("search", { ...alone(QUESTION), collections: ["journal"] })).results[0].collection).toBe("journal");
    // With nothing else to search, the default says why it found nothing.
    const only = await connected({ localOnly: new Set(["journal"]) });
    await only.call("create_collection", { source_kind: "file", name: "journal" });
    await only.call("index_path", { collection: "journal", path: "." });
    expect(await only.call("search", { ...alone(QUESTION) })).toMatchObject({ results: [], note: expect.stringContaining("RAG_LOCAL_ONLY_COLLECTIONS") });
  });

  it("refuses to embed a local-only collection at a remote provider, creating, moving or indexing it", async () => {
    const sent: string[] = [];
    const localOnly = new Set(["journal"]);
    const s = await connected({ localOnly, remote: fakeRemote({ sent }) });
    const refused = await s.call("create_collection", { source_kind: "file", name: "journal", embedding_provider: "cloudflare" });
    expect(refused.error).toMatchObject({ kind: "input" });
    expect(refused.error.message).toContain("RAG_LOCAL_ONLY_COLLECTIONS");
    expect((await s.call("list_collections")).count).toBe(0);
    expect(sent).toEqual([]);
    // Another name is not affected.
    expect(await s.call("create_collection", { source_kind: "file", name: "docs", embedding_provider: "cloudflare" })).toMatchObject({ created: true });
    // A collection made remote before its name was listed: refused until it is moved here.
    await s.call("create_collection", { source_kind: "file", name: "notes", embedding_provider: "cloudflare" });
    localOnly.add("notes");
    const probed = [...sent];
    const embeddedBefore = s.embedded.length;
    const indexed = await s.call("index_path", { collection: "notes", path: "." });
    expect(indexed.error).toMatchObject({ kind: "input" });
    expect(indexed.error.message).toContain("RAG_LOCAL_ONLY_COLLECTIONS");
    expect(await s.call("create_collection", { source_kind: "file", name: "notes" })).toMatchObject({ error: { kind: "input" } });
    expect(s.embedded.length).toBe(embeddedBefore);
    expect(await s.call("create_collection", { source_kind: "file", name: "notes", embedding_provider: "local" })).toMatchObject({ switched: { from: "cloudflare", to: "local" } });
    expect(await s.call("index_path", { collection: "notes", path: "." })).toMatchObject({ indexed: 3, embedding: { provider: "local" } });
    // Nothing but the probes of the two remote collections made before it was listed ever reached the provider.
    expect(sent).toEqual(probed);
  });

  it("refuses a snapshot of a local-only collection, whose copy would be searched remotely", async () => {
    const s = await withRemote();
    const refused = await s.call("snapshot_collections", { copies: [{ from: "journal", name: "journal-frozen" }] });
    expect(refused.error).toMatchObject({ kind: "input" });
    expect(refused.error.message).toContain("RAG_LOCAL_ONLY_COLLECTIONS");
    expect((await s.call("list_collections")).collections.map((c: { name: string }) => c.name)).toEqual(["docs", "journal"]);
    expect(await s.call("snapshot_collections", { copies: [{ from: "docs", name: "docs-frozen" }] })).toMatchObject({ snapshots: [{ name: "docs-frozen" }] });
  });

  it("changes nothing else: the other tools answer as usual, and health lists the names sorted", async () => {
    const s = await withRemote({ localOnly: new Set(["notes", "journal"]) });
    const source = join(s.inbox, "lease/contract.md");
    const found = await s.call("search", { ...alone(QUESTION), collections: ["journal"] });
    expect((await s.call("expand", { collection: "journal", id: found.results[0].id })).chunks.length).toBeGreaterThan(0);
    expect((await s.call("read_document", { collection: "journal", source })).chunks.length).toBeGreaterThan(0);
    expect((await s.call("list_sources", { collection: "journal" })).total).toBe(3);
    expect((await s.call("similar", { collection: "journal", source })).error).toBeUndefined();
    expect((await s.call("health")).local_only_collections).toEqual(["journal", "notes"]);
  });

  it("reads a name as a collection name, lowercased, and sets aside what is not one", () => {
    const parsed = localOnlyFrom({ RAG_LOCAL_ONLY_COLLECTIONS: "Journal, notes;old, journal notes ,archive_2,notes;old" });
    expect(parsed).toEqual({ names: new Set(["journal", "archive_2"]), invalid: ["notes;old", "journal notes"] });
    expect(buildDeps({ RAG_LOCAL_ONLY_COLLECTIONS: "Journal" }).localOnly).toEqual(new Set(["journal"]));
    expect(buildDeps({ RAG_LOCAL_ONLY_COLLECTIONS: "journal;notes" }).localOnlyInvalid).toEqual(["journal;notes"]);
  });

  it("fails health on an entry that is not a collection name, and lists names that match no collection yet", async () => {
    const parsed = localOnlyFrom({ RAG_LOCAL_ONLY_COLLECTIONS: "Journal,journal;notes,journal notes,later" });
    const s = await connected({ localOnly: parsed.names, localOnlyInvalid: parsed.invalid });
    await s.call("create_collection", { source_kind: "file", name: "journal" });
    const health = await s.call("health");
    expect(health.ok).toBe(false);
    expect(health.local_only_collections).toEqual(["journal", "later"]);
    expect(health.local_only_invalid).toEqual(["journal;notes", "journal notes"]);
    expect(health.local_only_unknown).toEqual(["later"]);
    // Only the setting's own problems: the extractors' (pdftotext, pandoc and the rest) depend on the machine running the tests.
    const localOnlyProblems = (problems: readonly string[] | undefined) => (problems ?? []).filter((p) => p.startsWith("RAG_LOCAL_ONLY_COLLECTIONS"));
    expect(localOnlyProblems(health.problems)).toEqual([expect.stringContaining('RAG_LOCAL_ONLY_COLLECTIONS lists "journal;notes"'), expect.stringContaining('lists "journal notes"')]);
    // A name with no collection yet is information, not a failure: the collection is covered once it exists.
    const fine = await connected({ localOnly: new Set(["later"]) });
    const ok = await fine.call("health");
    expect(ok).toMatchObject({ local_only_collections: ["later"], local_only_unknown: ["later"] });
    expect(ok.local_only_invalid).toBeUndefined();
    expect(localOnlyProblems(ok.problems)).toEqual([]);
    await fine.call("create_collection", { source_kind: "file", name: "later" });
    expect((await fine.call("health")).local_only_unknown).toBeUndefined();
  });

  it("says which local-only collections a default search left out, when others remain", async () => {
    const s = await withRemote();
    const byDefault = await s.call("search", { ...alone(QUESTION) });
    expect(byDefault).toMatchObject({ collections: ["docs"], left_out_local_only: ["journal"] });
    expect((await s.call("search", { ...alone(QUESTION), collections: ["docs"] })).left_out_local_only).toBeUndefined();
    expect((await s.call("search", { ...alone(QUESTION), collections: ["journal"] })).left_out_local_only).toBeUndefined();
    const plain = await withRemote({ localOnly: new Set() });
    expect((await plain.call("search", { ...alone(QUESTION) })).left_out_local_only).toBeUndefined();
  });

  it("is off when the variable is unset or empty: every search uses the configured provider", async () => {
    const env = (value: string | undefined): NodeJS.ProcessEnv => (value === undefined ? {} : { RAG_LOCAL_ONLY_COLLECTIONS: value });
    for (const value of [undefined, "", "  ", " , ,"]) expect(localOnlyFrom(env(value))).toEqual({ names: new Set(), invalid: [] });
    expect(localOnlyFrom(env(" journal, notes ,,journal"))).toEqual({ names: new Set(["journal", "notes"]), invalid: [] });
    expect(buildDeps(env("notes,journal")).localOnly).toEqual(new Set(["journal", "notes"]));
    expect(buildDeps({}).localOnly.size).toBe(0);
    expect(buildDeps({}).localOnlyInvalid).toEqual([]);

    const s = await withRemote({ localOnly: localOnlyFrom(env("")).names });
    const found = await s.call("search", { ...alone(QUESTION), limit: 10 });
    expect(found.collections).toEqual(["docs", "journal"]);
    expect(found.local_only).toBeUndefined();
    expect(found.inference.map((i: { provider: string }) => i.provider)).toEqual(["cloudflare", "cloudflare"]);
    expect(s.seen.embed.length).toBeGreaterThan(0);
    expect(await s.call("snapshot_collections", { copies: [{ from: "journal", name: "journal-frozen" }] })).toMatchObject({ snapshots: [{ name: "journal-frozen" }] });
    expect(await s.call("create_collection", { source_kind: "file", name: "remote", embedding_provider: "cloudflare" })).toMatchObject({ created: true });
    expect((await s.call("health")).local_only_collections).toEqual([]);
  });
});

describe("named-only collections", () => {
  const QUESTION = "Who pays for major repairs to the building structure?";

  /** A named-only "journal" and a regular "docs", both holding the same files, with a remote query provider configured. */
  const withRemote = async (over: { readonly namedOnly?: ReadonlySet<string>; readonly localOnly?: ReadonlySet<string> } = {}) => {
    const remote = remoteQueryInference();
    const s = await connected({ namedOnly: over.namedOnly ?? new Set(["journal"]), localOnly: over.localOnly ?? new Set(), inference: remote.inference, inferenceForOptions: remote.inferenceForOptions });
    for (const name of ["journal", "docs"]) {
      await s.call("create_collection", { source_kind: "file", name });
      await s.call("index_path", { collection: name, path: "." });
    }
    return { ...s, seen: remote.seen };
  };

  it("leaves them out of a search that names none and says so, and searches them when named, with the configured provider", async () => {
    const s = await withRemote();
    const byDefault = await s.call("search", { ...alone(QUESTION), limit: 10 });
    expect(byDefault).toMatchObject({ collections: ["docs"], left_out_named_only: ["journal"] });
    expect(byDefault.left_out_local_only).toBeUndefined();
    expect(byDefault.results.every((r: { collection: string }) => r.collection === "docs")).toBe(true);
    expect((await s.call("search", { ...alone(QUESTION), collections: [] })).collections).toEqual(["docs"]);
    // Named, it is an ordinary collection: the remote provider embeds and reranks, and nothing is reported left out.
    const named = await s.call("search", { ...alone(QUESTION), collections: ["journal"] });
    expect(named.results[0].collection).toBe("journal");
    expect(named.local_only).toBeUndefined();
    expect(named.left_out_named_only).toBeUndefined();
    expect(named.inference.map((i: { provider: string }) => i.provider)).toEqual(["cloudflare", "cloudflare"]);
    // Indexing at a remote provider and snapshots are not refused.
    expect(await s.call("create_collection", { source_kind: "file", name: "journal-remote", embedding_provider: "cloudflare" })).toMatchObject({ created: true });
    expect(await s.call("snapshot_collections", { copies: [{ from: "journal", name: "journal-frozen" }] })).toMatchObject({ snapshots: [{ name: "journal-frozen" }] });
    // With nothing else to search, the default says why it found nothing.
    const only = await connected({ namedOnly: new Set(["journal"]) });
    await only.call("create_collection", { source_kind: "file", name: "journal" });
    await only.call("index_path", { collection: "journal", path: "." });
    expect(await only.call("search", { ...alone(QUESTION) })).toMatchObject({ results: [], left_out_named_only: ["journal"], note: expect.stringContaining("RAG_NAMED_ONLY_COLLECTIONS") });
  });

  it("reports a collection on both lists as local-only, and keeps it local", async () => {
    const s = await withRemote({ localOnly: new Set(["journal"]) });
    const byDefault = await s.call("search", { ...alone(QUESTION) });
    expect(byDefault).toMatchObject({ collections: ["docs"], left_out_local_only: ["journal"] });
    expect(byDefault.left_out_named_only).toBeUndefined();
    expect((await s.call("search", { ...alone(QUESTION), collections: ["journal"] })).local_only).toEqual(["journal"]);
  });

  it("reads the variable like the local-only one, and health lists the names, the unknown and the invalid", async () => {
    const env = (value: string | undefined): NodeJS.ProcessEnv => (value === undefined ? {} : { RAG_NAMED_ONLY_COLLECTIONS: value });
    for (const value of [undefined, "", " , ,"]) expect(namedOnlyFrom(env(value))).toEqual({ names: new Set(), invalid: [] });
    expect(namedOnlyFrom(env("Journal, notes;old ,journal"))).toEqual({ names: new Set(["journal"]), invalid: ["notes;old"] });
    expect(buildDeps(env("notes,Journal")).namedOnly).toEqual(new Set(["journal", "notes"]));
    expect(buildDeps(env("notes,Journal")).localOnly.size).toBe(0);
    expect(buildDeps({}).namedOnlyInvalid).toEqual([]);

    const parsed = namedOnlyFrom(env("journal,later,journal;notes"));
    const s = await connected({ namedOnly: parsed.names, namedOnlyInvalid: parsed.invalid });
    await s.call("create_collection", { source_kind: "file", name: "journal" });
    const health = await s.call("health");
    expect(health.ok).toBe(false);
    expect(health).toMatchObject({ named_only_collections: ["journal", "later"], named_only_unknown: ["later"], named_only_invalid: ["journal;notes"], local_only_collections: [] });
    expect((health.problems ?? []).filter((p: string) => p.startsWith("RAG_NAMED_ONLY_COLLECTIONS"))).toEqual([expect.stringContaining('lists "journal;notes"')]);
    const plain = await connected();
    const fine = await plain.call("health");
    expect(fine.named_only_collections).toEqual([]);
    expect(fine.named_only_unknown).toBeUndefined();
    expect(fine.named_only_invalid).toBeUndefined();
  });
});

describe("token-bounded remote indexing", () => {
  it("returns a clear error for an oversized chunk before requesting or saving it", async () => {
    const sent: string[] = [];
    const remote = fakeRemote({ sent, tokenBudget: 1 });
    const s = await connected({ remote });
    await s.call("create_collection", { source_kind: "file", name: "docs", embedding_provider: "cloudflare" });
    sent.length = 0;

    const indexed = await s.call("index_path", { collection: "docs", path: s.inbox });
    expect(indexed.failed).toBeGreaterThan(0);
    expect(indexed.failed_files[0]?.error).toMatch(/chunk 1 estimates \d+ tokens, exceeding Workers AI's 1-token request budget/u);
    expect(indexed.chunks_embedded).toBe(0);
    expect(sent).toEqual([]);
    expect((await s.store.documents(SYSTEM_SCOPE, "docs", { limit: 20, offset: 0 })).total).toBe(0);
  });
});

describe("source kinds", () => {
  const issue = (n: number, state: string, updated: string, body: string) =>
    `---\nrag:\n  ref: github-issue:example/project#${n}\n  meta:\n    repo: example/project\n    number: ${n}\n    state: ${state}\n    created: 2024-01-01T00:00:00Z\n    updated: ${updated}\n    labels: [boiler]\n---\n# Issue ${n}\n\n${body}`;
  const withIssues = async (over: Parameters<typeof connected>[0] = {}) => {
    const s = await connected(over);
    await mkdir(join(s.inbox, "issues"));
    await writeFile(join(s.inbox, "issues/1.md"), issue(1, "open", "2024-01-01T00:00:00Z", "The boiler leaks water under the valve every morning."));
    await writeFile(join(s.inbox, "issues/2.md"), issue(2, "closed", "2025-12-30T00:00:00+02:00", "The boiler leaks water near the valve every morning."));
    await s.call("create_collection", { name: "issues", source_kind: "github-issue" });
    expect(await s.call("index_path", { collection: "issues", path: join(s.inbox, "issues") })).toMatchObject({ indexed: 2, failed: 0 });
    return s;
  };
  const BOILER = alone("Why does the boiler leak water at the valve?");

  it("describes each hit by its kind: reference, version, metadata and where to read the original", async () => {
    const s = await withIssues();
    const found = await s.call("search", { ...BOILER, collections: ["issues"] });
    const first = found.results.find((r: { source: string }) => r.source === "github-issue:example/project#2");
    expect(first).toMatchObject({
      ref: "github-issue:example/project#2",
      source_kind: "github-issue",
      version: "2025-12-29T22:00:00.000Z",
      meta: { repo: "example/project", number: 2, state: "closed", labels: ["boiler"], updated: "2025-12-29T22:00:00.000Z" },
      original: { url: "https://github.com/example/project/issues/2" },
    });
    // Only the body is indexed: the frontmatter is not part of any passage.
    expect(found.results.every((r: { text: string }) => !r.text.includes("rag:"))).toBe(true);
    const read = await s.call("read_document", { collection: "issues", source: "github-issue:example/project#1" });
    expect(read).toMatchObject({ ref: "github-issue:example/project#1", meta: { state: "open" }, original: { url: "https://github.com/example/project/issues/1" } });

    // A file's hit names its kind, its content hash as version and when it was modified, and no original beyond itself.
    await s.call("create_collection", { name: "docs", source_kind: "file" });
    await s.call("index_path", { collection: "docs", path: join(s.inbox, "lease") });
    const file = (await s.call("search", { ...alone("Who pays for major repairs?"), collections: ["docs"] })).results[0];
    expect(file).toMatchObject({ source: `file:${join(s.inbox, "lease/contract.md")}`, ref: `file:${join(s.inbox, "lease/contract.md")}`, source_kind: "file", meta: { modified: expect.any(String) } });
    expect(file.version).toMatch(/^[0-9a-f]{64}$/u);
    expect(file.original).toBeUndefined();
  });

  it("filters search and list_sources by metadata, and refuses a field a collection's kind does not declare", async () => {
    const s = await withIssues();
    const open = await s.call("search", { ...BOILER, collections: ["issues"], where: { state: "open" } });
    expect(open.results.length).toBeGreaterThan(0);
    expect(open.results.every((r: { source: string }) => r.source === "github-issue:example/project#1")).toBe(true);
    const recent = await s.call("search", { ...BOILER, collections: ["issues"], where: { updated: { gte: "2025-01-01T00:00:00Z" }, labels: { contains: "boiler" } } });
    expect(new Set(recent.results.map((r: { source: string }) => r.source))).toEqual(new Set(["github-issue:example/project#2"]));
    expect((await s.call("search", { ...BOILER, collections: ["issues"], where: { number: { gt: 2 } } })).results).toEqual([]);
    expect((await s.call("list_sources", { collection: "issues", where: { state: "closed" } })).sources.map((x: { source: string }) => x.source)).toEqual(["github-issue:example/project#2"]);

    const undeclared = await s.call("search", { ...BOILER, collections: ["issues"], where: { author: "someone" } });
    expect(undeclared.error).toMatchObject({ kind: "input" });
    expect(undeclared.error.message).toContain('do not declare "author"');
    await s.call("create_collection", { name: "docs", source_kind: "file" });
    const mixed = await s.call("search", { ...BOILER, collections: ["issues", "docs"], where: { state: "open" } });
    expect(mixed.error.message).toContain('collection "docs" holds file documents');
    expect((await s.call("search", { ...BOILER, collections: ["issues"], where: { state: "merged" } })).error).toMatchObject({ kind: "input" });
  });

  it("moves newer documents up only when prefer_recent asks, and says how much", async () => {
    const s = await withIssues();
    const plain = await s.call("search", { ...BOILER, collections: ["issues"] });
    expect(plain.preferred_recent).toBeUndefined();
    expect(plain.results.every((r: { scores: { recency?: number } }) => r.scores.recency === undefined)).toBe(true);
    const recent = await s.call("search", { ...BOILER, collections: ["issues"], prefer_recent: true });
    expect(recent.preferred_recent).toBe(true);
    const recency = (source: string) => recent.results.find((r: { source: string }) => r.source === source)?.scores.recency as number;
    expect(recency("github-issue:example/project#2")).toBeGreaterThan(recency("github-issue:example/project#1"));
    expect(recency("github-issue:example/project#2")).toBeLessThanOrEqual(1);
  });

  it("refuses a file that does not describe its document, naming the file and why", async () => {
    const s = await withIssues();
    await writeFile(join(s.inbox, "issues/3.md"), "# No frontmatter\n\nJust text.");
    await writeFile(join(s.inbox, "issues/4.md"), issue(4, "open", "2024-01-01T00:00:00Z", "text").replace("number: 4", "number: 5"));
    await writeFile(join(s.inbox, "issues/notes.txt"), "plain text");
    const out = await s.call("index_path", { collection: "issues", path: join(s.inbox, "issues") });
    expect(out).toMatchObject({ unchanged: 2, failed: 2 });
    const why = JSON.stringify(out);
    expect(why).toContain("no YAML frontmatter");
    expect(why).toContain("disagrees with the reference");
    expect(why).toContain("notes.txt");
    expect(why).toContain("reads markdown files that describe their document");
  });

  it("lists each collection's kind, needs one to make a collection, and keeps the one a collection has", async () => {
    const s = await withIssues();
    const listed = (await s.call("list_collections")).collections.find((c: { name: string }) => c.name === "issues");
    expect(listed).toMatchObject({ source_kind: "github-issue", source: { reference: "github-issue:<owner>/<repo>#<number>", versioning: "latest", recency: "updated", stale_after_days: 2 } });
    expect(Object.keys(listed.source.fields)).toEqual(["repo", "number", "state", "created", "updated", "labels", "status"]);
    const none = (await s.client.callTool({ name: "create_collection", arguments: { name: "more" } })) as { isError?: boolean; content: { text: string }[] };
    expect(none.isError).toBe(true);
    expect(none.content[0]?.text).toContain("source_kind");
    expect((await s.call("create_collection", { name: "issues", source_kind: "github-issue" })).created).toBe(false);
    const other = await s.call("create_collection", { name: "issues", source_kind: "file" });
    expect(other.error).toMatchObject({ kind: "input" });
    expect(other.error.message).toContain("github-issue");
  });

  it("keeps versions of a law apart by the days they were in force, and searches the one in force on a day", async () => {
    const s = await connected();
    await s.call("create_collection", { name: "laws", source_kind: "legislatie" });
    const unit = (text: string): number[] => {
      const v = fakeEmbed(text);
      const norm = Math.hypot(...v);
      return v.map((x) => x / norm);
    };
    const version = (from: string, to: string | undefined, body: string) =>
      JSON.stringify({
        ref: "legislatie:12345/art-2",
        meta: { act: "12345", unit: "art-2", url: "https://example.org/act/12345", consolidated: from },
        valid_from: from,
        ...(to === undefined ? {} : { valid_to: to }),
        chunks: [{ location: "Art. 2", body, embedding: unit(body) }],
      });
    const attach = (lines: readonly string[]) => {
      const bytes = Buffer.from(`${lines.join("\n")}\n`, "utf8");
      return { content_base64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
    };
    const imported = await s.call("import_chunks", { collection: "laws", model: "test/embed@r1", file: attach([version("2020-01-01", "2024-01-01", "The tax is ten percent of the income."), version("2024-01-01", undefined, "The tax is sixteen percent of the income.")]) });
    expect(imported).toMatchObject({ documents: 2, imported: 2 });
    const question = alone("What percent of the income is the tax?");
    const today = await s.call("search", { ...question, collections: ["laws"] });
    expect(today.as_of).toBe("2026-01-01");
    expect(today.results.map((r: { source: string }) => r.source)).toEqual(["legislatie:12345/art-2@2024-01-01"]);
    expect(today.results[0]).toMatchObject({ ref: "legislatie:12345/art-2", version: "2024-01-01", valid_from: "2024-01-01", original: { url: "https://example.org/act/12345" } });
    expect(today.results[0].valid_to).toBeUndefined();
    const then = await s.call("search", { ...question, collections: ["laws"], as_of: "2022-06-01" });
    expect(then.results.map((r: { source: string; valid_to: string }) => [r.source, r.valid_to])).toEqual([["legislatie:12345/art-2@2020-01-01", "2024-01-01"]]);
    expect((await s.call("search", { ...question, collections: ["laws"], as_of: "2019-12-31" })).results).toEqual([]);
    expect((await s.call("list_sources", { collection: "laws", as_of: "2024-01-01" })).sources.map((x: { source: string }) => x.source)).toEqual(["legislatie:12345/art-2@2024-01-01"]);
    const notADay = (await s.client.callTool({ name: "search", arguments: { ...question, collections: ["laws"], as_of: "2022-02-30" } })) as { isError?: boolean };
    expect(notADay.isError).toBe(true);

    const overlap = await s.call("import_chunks", { collection: "laws", model: "test/embed@r1", file: attach([version("2023-01-01", undefined, "Another text.")]) });
    expect(overlap.error).toMatchObject({ kind: "input" });
    expect(overlap.error.message).toContain("overlap");
  });

  it("names in health a migration that could not run and a collection that has no kind", async () => {
    const migration = {
      run: async () => undefined,
      stop: () => undefined,
      status: () => ({ file: "/srv/rag/migration.json", running: false, entries: [{ collection: "old", source_kind: "file", rule: "prefix", status: "failed" as const, error: '1 of the 2 sources cannot be given a file reference; the first, "notes/a.md": it does not start with "/"', at: "2026-01-01T00:00:00.000Z" }] }),
    };
    const s = await connected({ migration });
    await s.store.createCollection(SYSTEM_SCOPE, { name: "old", description: "", source_kind: null as unknown as string, model: "test/embed@r1", dimension: 64, provider: "local", provider_model: "test/embed@r1" });
    const health = await s.call("health");
    expect(health.source_migration).toMatchObject({ file: "/srv/rag/migration.json", entries: [{ collection: "old", status: "failed" }] });
    expect(health.problems).toContain('source migration of old to file (prefix): 1 of the 2 sources cannot be given a file reference; the first, "notes/a.md": it does not start with "/"');
    expect(health.problems).toContain("collection old has no source kind: it was made before kinds and is not migrated (RAG_SOURCE_MIGRATION_FILE)");
    // A collection without a kind is searched, never written.
    expect((await s.call("index_path", { collection: "old", path: s.inbox })).error.message).toContain("before collections had a source kind");
    expect((await s.call("search", { ...alone("rent"), collections: ["old"] })).error).toBeUndefined();
  });
});

describe("import_chunks", () => {
  const MODEL = "test/embed@r1";
  const unit = (text: string): number[] => {
    const v = fakeEmbed(text);
    const norm = Math.hypot(...v);
    return v.map((x) => x / norm);
  };
  const base64Of = (v: readonly number[]): string => Buffer.from(Float32Array.from(v).buffer).toString("base64");
  type Spec = { location: string; body: string; as?: "vector" | "embedding" };
  const chunk = ({ location, body, as = "vector" }: Spec) => (as === "vector" ? { location, body, vector: base64Of(unit(body)) } : { location, body, embedding: unit(body) });
  const doc = (ref: string, chunks: readonly Spec[], extra: Record<string, unknown> = {}) => JSON.stringify({ ref, ...extra, chunks: chunks.map(chunk) });
  const attach = (lines: readonly string[]) => {
    const bytes = Buffer.from(`${lines.join("\n")}\n`, "utf8");
    return { content_base64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex"), filename: "chunks.jsonl" };
  };
  const SPEC = "url:https://example.org/spec";
  const GUIDE = "url:https://example.org/guide";
  const specChunks: Spec[] = [
    { location: "Part 1", body: "The valve regulates the pressure of the boiler circuit." },
    { location: "Part 2", body: "Mosquitoes do not survive the winter in the greenhouse.", as: "embedding" },
  ];
  const guideChunks: Spec[] = [{ location: "Intro", body: "Watering the greenhouse happens early in the morning." }];
  const ready = async () => {
    const s = await connected();
    await s.call("create_collection", { name: "docs", source_kind: "url" });
    return s;
  };

  it("stores documents with the vectors given, embeds nothing, and every reader finds them", async () => {
    const s = await ready();
    const before = s.embedded.length;
    const out = await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(SPEC, specChunks), doc(GUIDE, guideChunks)]) });
    expect(out).toMatchObject({ collection: "docs", model: MODEL, documents: 2, imported: 2, unchanged: 0, added: 3, kept: 0, removed: 0 });
    expect(out.file).toMatchObject({ name: "chunks.jsonl" });
    expect(out.imported_sources.map((x: { source: string }) => x.source)).toEqual([SPEC, GUIDE]);
    expect(s.embedded.length).toBe(before);

    // By vector: the question is embedded here, and meets the stored vector.
    const byVector = await s.call("search", { ...alone("pressure of the boiler circuit valve"), rerank: false, limit: 1 });
    expect(byVector.results[0]).toMatchObject({ source: SPEC, location: "Part 1" });
    // By full text: the word is only in the body.
    const byText = await s.call("search", { ...alone("mosquitoes"), rerank: false, limit: 1 });
    expect(byText.results[0]).toMatchObject({ source: SPEC, location: "Part 2" });
    expect((await s.call("search", { ...alone("pressure valve"), limit: 1 })).results[0].source).toBe(SPEC);

    const whole = await s.call("read_document", { collection: "docs", source: SPEC });
    expect(whole.chunks.map((c: { location: string; text: string }) => [c.location, c.text])).toEqual(specChunks.map((c) => [c.location, c.body]));
    const around = await s.call("expand", { collection: "docs", id: byText.results[0].id, before: 1, after: 0 });
    expect(around.chunks.map((c: { location: string }) => c.location)).toEqual(["Part 1", "Part 2"]);
    expect((await s.call("similar", { collection: "docs", source: GUIDE })).results.map((r: { source: string }) => r.source)).toContain(SPEC);

    const listed = await s.call("list_sources", { collection: "docs" });
    expect(listed.sources.map((x: { source: string; kind: string; chunks: number; extraction: string; pages?: number }) => [x.source, x.kind, x.chunks, x.extraction, x.pages])).toEqual([
      [GUIDE, "import", 1, `import:${MODEL}`, undefined],
      [SPEC, "import", 2, `import:${MODEL}`, undefined],
    ]);
    const stored = s.store.rows().find((r) => r.body.startsWith("The valve"));
    expect(stored?.embedding.map((x) => Math.round(x * 1e5))).toEqual(unit(stored?.body ?? "").map((x) => Math.round(x * 1e5)));
  });

  it("reads the file from a path inside a root as well", async () => {
    const s = await ready();
    await writeFile(join(s.inbox, "chunks.jsonl"), `${doc(SPEC, specChunks)}\n`);
    expect(await s.call("import_chunks", { collection: "docs", model: MODEL, file: { path: "chunks.jsonl" } })).toMatchObject({ documents: 1, added: 2 });
    expect(await s.call("import_chunks", { collection: "docs", model: MODEL, file: { path: "../outside.jsonl" } })).toMatchObject({ error: { kind: "input" } });
    expect(await s.call("import_chunks", { collection: "docs", model: MODEL, file: { path: "chunks.jsonl", content_base64: "AAAA", sha256: "0".repeat(64) } })).toMatchObject({ error: { kind: "input" } });
  });

  it("passes over an unchanged document, and a repeated call changes nothing", async () => {
    const s = await ready();
    const file = attach([doc(SPEC, specChunks), doc(GUIDE, guideChunks)]);
    await s.call("import_chunks", { collection: "docs", model: MODEL, file });
    const rows = s.store.rows();
    const again = await s.call("import_chunks", { collection: "docs", model: MODEL, file });
    expect(again).toMatchObject({ documents: 2, imported: 0, unchanged: 2, added: 0, kept: 0, removed: 0 });
    expect(again.unchanged_sources).toEqual([SPEC, GUIDE]);
    expect(s.store.rows()).toEqual(rows);
  });

  it("changes a document: new chunks added, gone ones removed, unchanged ones keep the vector they have", async () => {
    const s = await ready();
    await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(SPEC, specChunks)]) });
    const first = s.store.rows().find((r) => r.location === "Part 1");
    // The kept chunk arrives with another vector in the new file: the stored one stays.
    const kept = { ...chunk(specChunks[0] as Spec), vector: base64Of(unit("something else entirely")) };
    const changed = JSON.stringify({ ref: SPEC, chunks: [kept, chunk({ location: "Part 3", body: "A third part about the flue pipe." })] });
    const out = await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([changed]) });
    expect(out).toMatchObject({ documents: 1, imported: 1, unchanged: 0, added: 1, kept: 1, removed: 1 });
    expect(out.imported_sources[0]).toEqual({ source: SPEC, chunks: 2, added: 1, kept: 1, removed: 1 });
    expect(s.store.rows().find((r) => r.location === "Part 1")?.embedding).toEqual(first?.embedding);
    expect(s.store.rows().some((r) => r.location === "Part 2")).toBe(false);
    expect((await s.call("read_document", { collection: "docs", source: SPEC })).chunks.map((c: { location: string }) => c.location)).toEqual(["Part 1", "Part 3"]);
  });

  it("takes the document's sha256 as given, and one it computes from the chunks otherwise", async () => {
    const s = await ready();
    const given = "ab".repeat(32);
    await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(SPEC, specChunks, { sha256: given.toUpperCase() }), doc(GUIDE, guideChunks)]) });
    const listed = (await s.call("list_sources", { collection: "docs" })).sources as { source: string; sha256: string; size: number }[];
    expect(listed.find((x) => x.source === SPEC)?.sha256).toBe(given);
    expect(listed.find((x) => x.source === GUIDE)?.sha256).toBe(createHash("sha256").update(JSON.stringify(guideChunks.map((c) => [c.location, c.body]))).digest("hex"));
    expect(listed.find((x) => x.source === GUIDE)?.size).toBe(Buffer.byteLength(doc(GUIDE, guideChunks)));
    // The same given hash with changed chunks is the publisher's word that nothing changed.
    const again = await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(SPEC, guideChunks, { sha256: given })]) });
    expect(again).toMatchObject({ unchanged: 1, imported: 0 });
  });

  it("refuses another model, a snapshot, an unknown collection and a prefix without prune, writing nothing", async () => {
    const s = await ready();
    const file = attach([doc(SPEC, specChunks)]);
    const wrong = await s.call("import_chunks", { collection: "docs", model: "test/embed@r2", file });
    expect(wrong).toMatchObject({ error: { kind: "input" } });
    expect(wrong.error.message).toContain("test/embed@r1");
    expect(await s.call("import_chunks", { collection: "docs", model: "test/embed", file })).toMatchObject({ error: { kind: "input" } });
    expect(await s.call("import_chunks", { collection: "nope", model: MODEL, file })).toMatchObject({ error: { kind: "not_found" } });
    expect(await s.call("import_chunks", { collection: "docs", model: MODEL, file, prefix: "url:https://example.org/" })).toMatchObject({ error: { kind: "input" } });
    await s.call("snapshot_collections", { copies: [{ from: "docs", name: "frozen" }] });
    expect(await s.call("import_chunks", { collection: "frozen", model: MODEL, file })).toMatchObject({ error: { kind: "input" } });
    expect(s.store.rows()).toEqual([]);
  });

  it("refuses a local-only collection that is embedded at a remote provider, as indexing does", async () => {
    const s = await connected({ localOnly: new Set(["private"]) });
    await s.call("create_collection", { name: "private", source_kind: "url" });
    expect(await s.call("import_chunks", { collection: "private", model: MODEL, file: attach([doc(SPEC, specChunks)]) })).toMatchObject({ documents: 1, added: 2 });
    await s.store.setProvider(SYSTEM_SCOPE, "private", { provider: "cloudflare", provider_model: "@cf/test/embed" });
    expect(await s.call("import_chunks", { collection: "private", model: MODEL, file: attach([doc(GUIDE, guideChunks)]) })).toMatchObject({ error: { kind: "input" } });
  });

  describe("a file with a wrong line", () => {
    const good = doc(GUIDE, guideChunks);
    const withVector = (vector: unknown) => JSON.stringify({ ref: SPEC, chunks: [{ location: "Part 1", body: "Some text.", vector }] });
    const withEmbedding = (embedding: unknown) => JSON.stringify({ ref: SPEC, chunks: [{ location: "Part 1", body: "Some text.", embedding }] });
    const zeros = (n: number) => Array.from({ length: n }, () => 0);
    const cases: readonly (readonly [string, string, RegExp])[] = [
      ["a vector of the wrong dimension", withVector(base64Of(unit("garden path").slice(0, 63))), /line 2: chunk 1: "vector" holds 252 bytes/u],
      ["an embedding of the wrong dimension", withEmbedding(unit("garden path").slice(0, 10)), /line 2: chunk 1: "embedding" holds 10 numbers/u],
      ["a vector that is not normalised", withVector(base64Of(unit("garden path").map((v) => v * 3))), /line 2: chunk 1: the vector's L2 norm is 3/u],
      ["a zero embedding", withEmbedding(zeros(64)), /L2 norm is 0,/u],
      ["a non-finite vector", withVector(base64Of([Number.NaN, ...unit("garden path").slice(1)])), /line 2: chunk 1: the vector holds a value that is not a finite number/u],
      ["an infinite vector", withVector(base64Of([Number.POSITIVE_INFINITY, ...zeros(63)])), /not a finite number/u],
      ["an embedding with a string in it", withEmbedding(["1", ...zeros(63)]), /"embedding" must hold only numbers/u],
      ["a vector that is not base64", withVector("not base64!"), /not standard base64/u],
      ["both encodings", JSON.stringify({ ref: SPEC, chunks: [{ location: "a", body: "b", vector: "AAAA", embedding: [1] }] }), /exactly one of "vector"/u],
      ["neither encoding", JSON.stringify({ ref: SPEC, chunks: [{ location: "a", body: "b" }] }), /exactly one of "vector"/u],
      ["a reference that is a path", doc("/srv/docs/a.md", guideChunks), /line 2: "\/srv\/docs\/a.md" is not a url reference: those read url:<https URL>/u],
      ["a reference of another kind", doc("notes:shared/a.md", guideChunks), /line 2: "notes:shared\/a.md" is not a url reference/u],
      ["an address that is not https", doc("url:http://example.org/a", guideChunks), /the URL is https/u],
      ["a version that is not a sha256", JSON.stringify({ ref: SPEC, version: "v1", chunks: [chunk(guideChunks[0] as Spec)] }), /version/u],
      ["a metadata key the kind does not have", doc(SPEC, guideChunks, { meta: { author: "someone" } }), /author/u],
      ["a published day that is not one", doc(SPEC, guideChunks, { meta: { published: "2026-02-30" } }), /published/u],
      ["validity on a kind with one version per reference", doc(SPEC, guideChunks, { valid_from: "2026-01-01" }), /valid_from/u],
      ["a source that is not the document's key", doc(SPEC, guideChunks, { source: "https://example.org/spec" }), /"source" is "https:\/\/example.org\/spec", and this document's key is "url:https:\/\/example.org\/spec"/u],
      ["a reference with a newline", doc("url:https://example.org/a\nb", guideChunks), /no control character/u],
      ["a reference with a DEL", doc("url:https://example.org/a\u007fb", guideChunks), /no control character/u],
      ["a location with a tab", JSON.stringify({ ref: SPEC, chunks: [{ location: "a\tb", body: "text", embedding: unit("garden path") }] }), /line 2: chunk 1: "location" holds a control character/u],
      ["an empty reference", doc("", guideChunks), /ref is required: a reference such as url:<https URL>/u],
      ["a reference with white space around it", doc(" url:https://example.org/a", guideChunks), /white space/u],
      ["the same reference twice", doc(GUIDE, guideChunks), /line 2: "url:https:\/\/example.org\/guide" is the document on line 1/u],
      ["no chunks", JSON.stringify({ ref: SPEC, chunks: [] }), /at least one chunk/u],
      ["an empty body", JSON.stringify({ ref: SPEC, chunks: [{ location: "a", body: "  ", embedding: unit("garden path") }] }), /"body" must be a string with some text/u],
      ["a body with a NUL character", JSON.stringify({ ref: SPEC, chunks: [{ location: "a", body: "a\u0000b", embedding: unit("garden path") }] }), /NUL/u],
      ["an unknown key", JSON.stringify({ ref: SPEC, chunks: [], text: "x" }), /unknown key "text"/u],
      ["an unknown chunk key", JSON.stringify({ ref: SPEC, chunks: [{ location: "a", body: "b", embedding: unit("garden path"), score: 1 }] }), /chunk 1: unknown key "score"/u],
      ["a sha256 that is not one", doc(SPEC, specChunks, { sha256: "abc" }), /"sha256" must be 64 hex/u],
      ["a line that is not JSON", "{ nope", /line 2: not valid JSON/u],
      ["a line that is not an object", "[1]", /not a JSON object/u],
    ];
    it.each(cases)("refuses %s with its line number, and stores none of the file", async (_name, bad, message) => {
      const s = await ready();
      const out = await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([good, bad, doc(SPEC, specChunks)]) });
      expect(out).toMatchObject({ error: { kind: "input" } });
      expect(out.error.message).toMatch(message);
      expect(s.store.rows()).toEqual([]);
      expect((await s.call("list_sources", { collection: "docs" })).total).toBe(0);
    });

    it("refuses a file that is not UTF-8, and an empty one", async () => {
      const s = await ready();
      const raw = (bytes: Buffer) => ({ content_base64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") });
      expect((await s.call("import_chunks", { collection: "docs", model: MODEL, file: raw(Buffer.from([0x7b, 0xff, 0xfe])) })).error.message).toContain("UTF-8");
      expect((await s.call("import_chunks", { collection: "docs", model: MODEL, file: raw(Buffer.from("\n\n")) })).error.message).toContain("no document");
    });

    it("ignores blank lines and a final line without a newline, counting lines as the file has them", async () => {
      const s = await ready();
      const bytes = Buffer.from(`${doc(SPEC, specChunks)}\r\n\r\n${doc(GUIDE, guideChunks)}`, "utf8");
      const file = { content_base64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
      expect(await s.call("import_chunks", { collection: "docs", model: MODEL, file })).toMatchObject({ documents: 2 });
      const broken = Buffer.from(`${doc(SPEC, specChunks)}\n\n{`, "utf8");
      const out = await s.call("import_chunks", { collection: "docs", model: MODEL, file: { content_base64: broken.toString("base64"), sha256: createHash("sha256").update(broken).digest("hex") } });
      expect(out.error.message).toContain("line 3:");
    });
  });

  it("gives a repeated chunk an id of its own, as indexing does", async () => {
    const s = await ready();
    const twice: Spec[] = [{ location: "A", body: "Same footer text." }, { location: "A", body: "Same footer text." }];
    await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(SPEC, twice)]) });
    expect(new Set(s.store.rows().map((r) => r.id)).size).toBe(2);
    expect(await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(SPEC, twice)]) })).toMatchObject({ unchanged: 1 });
  });

  describe("prune", () => {
    it("removes only the documents under the prefix that the file no longer holds", async () => {
      const s = await ready();
      const A = "url:https://example.org/docs/a";
      const B = "url:https://example.org/docs/b";
      const C = "url:https://example.org/docs/b/c";
      await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(A, guideChunks), doc(B, guideChunks), doc(C, specChunks), doc("url:https://example.org/other/x", guideChunks)]) });
      expect((await s.call("list_sources", { collection: "docs" })).total).toBe(4);
      // b goes, a stays; c, below b, is in the file and stays too.
      const out = await s.call("import_chunks", { collection: "docs", model: MODEL, prune: true, prefix: "url:https://example.org/docs/", file: attach([doc(A, guideChunks), doc(C, specChunks)]) });
      expect(out).toMatchObject({ documents: 2, unchanged: 2, imported: 0, pruned: 1, pruned_sources: [B] });
      const left = (await s.call("list_sources", { collection: "docs" })).sources.map((x: { source: string }) => x.source);
      expect(left).toContain(A);
      expect(left).toContain(C);
      expect(left).toContain("url:https://example.org/other/x");
      expect(left).not.toContain(B);
    });

    it("does not run for a file with a wrong line, nor when the call is cancelled, and needs a long prefix that is not a path", async () => {
      const s = await ready();
      const A = "url:https://example.org/docs/a";
      await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(A, guideChunks)]) });
      const bad = await s.call("import_chunks", { collection: "docs", model: MODEL, prune: true, prefix: "url:https://example.org/docs/", file: attach([doc(SPEC, specChunks), "{"]) });
      expect(bad).toMatchObject({ error: { kind: "input" } });
      expect((await s.call("list_sources", { collection: "docs" })).total).toBe(1);
      const file = attach([doc(SPEC, specChunks)]);
      const short = (await s.client.callTool({ name: "import_chunks", arguments: { collection: "docs", model: MODEL, prune: true, prefix: "short", file } })) as { isError?: boolean; content: { text: string }[] };
      expect(short.isError).toBe(true);
      expect(short.content[0]?.text).toContain("prefix");
      for (const prefix of ["/srv/docs/files", undefined]) {
        expect(await s.call("import_chunks", { collection: "docs", model: MODEL, prune: true, ...(prefix === undefined ? {} : { prefix }), file })).toMatchObject({ error: { kind: "input" } });
      }
      expect((await s.call("list_sources", { collection: "docs" })).total).toBe(1);
    });
  });

  it("is never touched by index_path, with or without prune, and remove_source removes it by its source", async () => {
    const s = await ready();
    await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(SPEC, specChunks), doc(GUIDE, guideChunks)]) });
    const embedded = s.embedded.length;
    // A page index_path reads says what it is in its frontmatter; the files without one are refused, naming why.
    const page = join(s.inbox, "page.md");
    await writeFile(page, "---\nrag:\n  ref: url:https://example.org/page\n  meta:\n    title: The page\n---\n# Page\n\nThe gate of the garden closes at nine.");
    const indexed = await s.call("index_path", { collection: "docs", path: s.inbox, prune: true, force: true });
    expect(indexed).toMatchObject({ indexed: 1, sources_pruned: 0 });
    expect(indexed.failed).toBeGreaterThan(0);
    const afterwards = await s.call("index_path", { collection: "docs", path: page, prune: true });
    expect(afterwards).toMatchObject({ unchanged: 1, sources_pruned: 0 });
    expect((await s.call("list_sources", { collection: "docs", prefix: "url:" })).total).toBe(3);
    expect(s.embedded.length).toBeGreaterThan(embedded);
    expect(s.embedded.join(" ")).not.toContain("valve regulates");

    expect(await s.call("remove_source", { collection: "docs", path: SPEC })).toMatchObject({ path: SPEC, documents_removed: 1 });
    expect(await s.call("remove_source", { collection: "docs", path: SPEC })).toMatchObject({ documents_removed: 0 });
    expect((await s.call("list_sources", { collection: "docs", prefix: "url:" })).sources.map((x: { source: string }) => x.source)).toEqual([GUIDE, "url:https://example.org/page"]);
    expect(s.store.rows().some((r) => r.source === SPEC)).toBe(false);
    // The page is removed by the file it was read from, as a file collection's documents are.
    expect(await s.call("remove_source", { collection: "docs", path: page })).toMatchObject({ documents_removed: 1 });
    expect((await s.call("list_sources", { collection: "docs" })).sources.map((x: { source: string }) => x.source)).toEqual([GUIDE]);
  });

  it("removes an imported document by its exact source only, never what is under it or what starts like it", async () => {
    const s = await ready();
    const A = "url:https://example.org/docs/a";
    await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(A, guideChunks), doc(`${A}/b`, guideChunks), doc("url:https://example.org/docs/ab", guideChunks)]) });
    expect(await s.call("remove_source", { collection: "docs", path: "url:" })).toMatchObject({ documents_removed: 0 });
    expect(await s.call("remove_source", { collection: "docs", path: `${A}/` })).toMatchObject({ documents_removed: 0 });
    expect(await s.call("remove_source", { collection: "docs", path: A })).toMatchObject({ documents_removed: 1 });
    expect((await s.call("list_sources", { collection: "docs" })).sources.map((x: { source: string }) => x.source)).toEqual([`${A}/b`, "url:https://example.org/docs/ab"]);
  });

  describe("force", () => {
    it("rewrites an unchanged document and gives every chunk the file's vector, the stored ones too", async () => {
      const s = await ready();
      const file = attach([doc(SPEC, specChunks)]);
      await s.call("import_chunks", { collection: "docs", model: MODEL, file });
      const remade = JSON.stringify({ ref: SPEC, chunks: specChunks.map((c) => ({ location: c.location, body: c.body, embedding: unit("something else entirely") })) });
      // Without force the document is passed over, and the stored vectors stay.
      const plain = await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([remade]) });
      expect(plain).toMatchObject({ unchanged: 1, imported: 0 });
      expect(plain.rewritten).toBeUndefined();
      expect(s.store.rows().find((r) => r.location === "Part 1")?.embedding.map((x) => Math.round(x * 1e4))).toEqual(unit(specChunks[0]?.body ?? "").map((x) => Math.round(x * 1e4)));
      const forced = await s.call("import_chunks", { collection: "docs", model: MODEL, force: true, file: attach([remade]) });
      expect(forced).toMatchObject({ documents: 1, imported: 1, unchanged: 0, added: 0, kept: 0, removed: 0, rewritten: 2 });
      const want = unit("something else entirely").map((x) => Math.round(x * 1e4));
      expect(s.store.rows().map((r) => r.embedding.map((x) => Math.round(x * 1e4)))).toEqual([want, want]);
      expect(s.store.rows()).toHaveLength(2);
    });
  });

  it("does not prune when the call is cancelled during its last document", async () => {
    const s = await ready();
    const A = "url:https://example.org/docs/a";
    await s.call("import_chunks", { collection: "docs", model: MODEL, file: attach([doc(A, guideChunks), doc("url:https://example.org/docs/b", guideChunks)]) });
    const abort = new AbortController();
    const bytes = Buffer.from(`${doc(A, specChunks)}\n`);
    const deps = {
      store: { ...s.store, saveDocument: async (...args: Parameters<Store["saveDocument"]>) => { const saved = await s.store.saveDocument(...args); abort.abort(); return saved; } },
      sources: { read: async () => ({ bytes, sha256: "0".repeat(64), size: bytes.length, name: "c.jsonl" }) },
      now: () => new Date(),
      localOnly: new Set<string>(),
      models: () => [],
    } as unknown as Deps;
    const out = await inCall({ signal: abort.signal }, () => importChunks(deps, SYSTEM_SCOPE, { collection: "docs", file: { path: "x" }, model: MODEL, force: false, prune: true, prefix: "url:https://example.org/docs/" }));
    expect(out).toMatchObject({ imported: 1, pruned: 0, prune_skipped: "the call was cancelled", cancelled: true });
    expect((await s.call("list_sources", { collection: "docs" })).total).toBe(2);
  });

  it("describes the file, the model check and the query model in the tool", async () => {
    const s = await ready();
    const tool = (await s.client.listTools()).tools.find((t) => t.name === "import_chunks");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
    expect(tool?.description).toContain("JSONL");
    expect(tool?.description).toContain("query model");
    expect(JSON.stringify(tool?.inputSchema)).toContain("content_base64");
  });
});

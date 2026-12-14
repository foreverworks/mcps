/**
 * A collection kept in step with a notes server, end to end: the real notes server (its program, started as a
 * child process over HTTP with its own database), this server's real follower and store on Postgres with
 * pgvector, and a small stand-in for the embedding endpoint, so nothing leaves the machine. Opt-in like
 * store.pg.test.ts, skipped unless RAG_TEST_DATABASE_URL names a server whose role may create databases and the
 * vector extension.
 *
 *   docker run -d --rm --name rag-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 pgvector/pgvector:0.8.7-pg17
 *   RAG_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:55432/postgres npm test -w @foreverworks/mcp-rag
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client, StreamableHTTPClientTransport } from "@foreverworks/mcp-kit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import type { Deps, Follower } from "../src/app/ports.js";
import { accessDeps } from "./accessDeps.js";
import { SYSTEM_SCOPE } from "../src/app/systemScope.js";
import { checkHealth } from "../src/app/usecases/health.js";
import { embeddingModelsFrom, followConfigFrom } from "../src/composition.js";
import { makeFollower } from "../src/app/follow/follower.js";
import { makePool, poolConfigOf } from "../src/infra/database.js";
import { makeExtractor } from "../src/infra/extract.js";
import { makeReranker } from "../src/infra/models.js";
import { makeNotesFeed } from "../src/infra/notesFeed.js";
import { makeSources } from "../src/infra/sources.js";
import { makeStore } from "../src/infra/store.js";
import { sha256, sleep, until } from "./followHarness.js";
import { fakeEmbed } from "./memoryStore.js";

declare module "vitest" {
  export interface ProvidedContext {
    ragTestDatabaseUrl: string;
  }
}

const adminUrl = inject("ragTestDatabaseUrl");
const REPO = join(import.meta.dirname, "..", "..", "..");
const ROOT = "notes:shared/memory";
const WRITER = "token-writer-0123456789abcdef";
const FOLLOWER = "token-follower-0123456789abcdef";

const freePort = async (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

describe.skipIf(adminUrl === "")("a collection kept in step with a real notes server", () => {
  const suffix = randomBytes(6).toString("hex");
  const ragDatabase = `rag_follow_${suffix}`;
  const notesDatabase = `notes_follow_${suffix}`;
  const urlOf = (database: string): string => {
    if (adminUrl === "") return "";
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    return u.href;
  };
  const pool = makePool({ RAG_DATABASE_URL: urlOf(ragDatabase) });
  const store = makeStore(pool);
  let embedStub: Server;
  let notesProcess: ChildProcess | undefined;
  let notesLog = "";
  let writer: Client;
  let notesUrl = "";
  let followFile = "";
  let deps: Deps;
  let embedUrl = "";
  const followers: Follower[] = [];

  const make = (): Follower => {
    const config = followConfigFrom({ RAG_FOLLOW_FILE: followFile });
    if (config === undefined) throw new Error("no follow configuration");
    const follower = makeFollower({ deps, config, feed: makeNotesFeed({ url: config.url, tokenFile: config.tokenFile }), log: () => undefined });
    followers.push(follower);
    return follower;
  };
  const note = async (tool: string, args: Record<string, unknown>): Promise<{ version?: number; error?: { kind: string } }> => {
    const result = (await writer.callTool({ name: tool, arguments: args })) as { content: { text: string }[] };
    return JSON.parse(result.content[0]?.text ?? "{}") as { version?: number; error?: { kind: string } };
  };
  const sources = async (): Promise<string[]> => (await store.documents(SYSTEM_SCOPE, "memory", { limit: 1000, offset: 0 })).rows.map((r) => r.source).sort();
  const indexedAs = async (source: string, content: string): Promise<boolean> => (await store.document(SYSTEM_SCOPE, "memory", source))?.sha256 === (await sha256(content));

  beforeAll(async () => {
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`CREATE DATABASE ${ragDatabase}`);
      await admin.query(`CREATE DATABASE ${notesDatabase}`);
    } finally {
      await admin.end();
    }
    // A stand-in for the embedding endpoint: text-embeddings-inference's routes, with a word-bag vector.
    embedStub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/info") return void res.end(JSON.stringify({ model_id: "stub/embed", model_sha: "1" }));
        if (req.url === "/embed") return void res.end(JSON.stringify((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { inputs: string[] }).inputs.map((t) => fakeEmbed(t))));
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => embedStub.listen(0, "127.0.0.1", resolve));
    embedUrl = `http://127.0.0.1:${(embedStub.address() as AddressInfo).port}`;

    const dir = await mkdtemp(join(tmpdir(), "rag-follow-it-"));
    const tokens = join(dir, "tokens");
    await (await import("node:fs/promises")).mkdir(tokens);
    await writeFile(join(tokens, "token-writer"), WRITER);
    await writeFile(join(tokens, "token-follower"), FOLLOWER);
    const notesConfig = join(dir, "notes.json");
    await writeFile(notesConfig, JSON.stringify({ layers: { shared: {}, other: {} }, clients: { writer: { shared: "write", other: "write" }, follower: { shared: "read", other: "read" } } }));
    const port = await freePort();
    notesUrl = `http://127.0.0.1:${port}/mcp`;
    notesProcess = spawn(process.execPath, ["--import", "tsx", join(REPO, "servers", "notes", "src", "index.ts")], {
      cwd: REPO,
      env: { NOTES_DATABASE_URL: urlOf(notesDatabase), NOTES_CONFIG: notesConfig, MCP_HTTP_PORT: String(port), MCP_HTTP_TOKENS_DIR: tokens },
      stdio: ["ignore", "ignore", "pipe"],
    });
    notesProcess.stderr?.on("data", (d: Buffer) => (notesLog += d.toString("utf8")));
    const exited = new Promise<never>((_, reject) => notesProcess?.once("exit", (code) => reject(new Error(`the notes server exited (${code}): ${notesLog.slice(-500)}`))));
    const listening = (async () => {
      for (;;) {
        try {
          await fetch(`http://127.0.0.1:${port}/`);
          return;
        } catch {
          await sleep(100);
        }
      }
    })();
    await Promise.race([listening, exited]);
    writer = new Client({ name: "writer", version: "1" });
    await writer.connect(new StreamableHTTPClientTransport(new URL(notesUrl), { requestInit: { headers: { authorization: `Bearer ${WRITER}` } } }));

    const tokenFile = join(dir, "follower-token");
    await writeFile(tokenFile, `${FOLLOWER}\n`);
    followFile = join(dir, "follow.json");
    await writeFile(
      followFile,
      JSON.stringify({
        url: notesUrl,
        token_file: tokenFile,
        reconcile_minutes: 60,
        follows: [{ layer: "shared", prefix: "memory/", recursive: false, collection: "memory", description: "Memory notes, followed" }],
      }),
    );
    deps = {
      ...accessDeps(),
      localOnly: new Set(),
      localOnlyInvalid: [],
      namedOnly: new Set(),
      namedOnlyInvalid: [],
      store,
      models: embeddingModelsFrom({ RAG_EMBED_URL: embedUrl }),
      providers: { cloudflare: { missing: async () => ["RAG_CLOUDFLARE_ACCOUNT_ID"] } },
      reranker: makeReranker({ url: embedUrl, variable: "RAG_RERANK_URL" }),
      extractor: makeExtractor(),
      sources: makeSources([], { maxBytes: 50 * 1024 * 1024 }),
      settings: { language: "eng", embedBatch: 8, rerankBatch: 8, remoteConcurrency: 2 },
      now: () => new Date(),
    };
  }, 90_000);

  afterAll(async () => {
    await Promise.all(followers.map((f) => f.stop()));
    await writer?.close().catch(() => undefined);
    if (notesProcess?.pid !== undefined && notesProcess.exitCode === null) {
      notesProcess.kill("SIGTERM");
      await new Promise<void>((resolve) => notesProcess?.once("exit", () => resolve()));
    }
    await new Promise<void>((resolve) => embedStub?.close(() => resolve()));
    await (await pool().catch(() => undefined))?.end();
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${ragDatabase} WITH (FORCE)`);
      await admin.query(`DROP DATABASE IF EXISTS ${notesDatabase} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }, 60_000);

  it("indexes an edit, removes an archived note and moves a renamed one, each within seconds, with the lag in health", async () => {
    const follower = make();
    follower.start();
    const status = () => follower.status().follows[0];
    await until(() => status()?.last_reconcile !== undefined && status()?.connected === true, 20_000);
    // The collection did not exist: the follower made it, with the follow's description.
    expect((await store.collections(SYSTEM_SCOPE)).map((c) => [c.name, c.description])).toEqual([["memory", "Memory notes, followed"]]);

    const first = "# Greenhouse\n\nThe greenhouse is watered early in the morning.";
    expect((await note("put", { layer: "shared", path: "memory/a.md", content: first, base_version: 0 })).version).toBe(1);
    // A note outside the prefix, and one in another layer, are not the follow's.
    await note("put", { layer: "shared", path: "elsewhere/x.md", content: "# Not ours\n\nignored", base_version: 0 });
    await note("put", { layer: "other", path: "memory/y.md", content: "# Another layer\n\nignored", base_version: 0 });
    const wrote = Date.now();
    await until(() => indexedAs(`${ROOT}/a.md`, first), 15_000);
    expect(Date.now() - wrote).toBeLessThan(10_000);

    const edited = "# Greenhouse\n\nThe greenhouse is watered at noon, and the tomatoes are picked on Friday.";
    await note("put", { layer: "shared", path: "memory/a.md", content: edited, base_version: 1 });
    await until(() => indexedAs(`${ROOT}/a.md`, edited), 15_000);

    await note("put", { layer: "shared", path: "memory/b.md", content: "# Lease\n\nThe tenant pays the rent by the fifth.", base_version: 0 });
    await until(async () => (await sources()).includes(`${ROOT}/b.md`), 15_000);
    await note("archive", { layer: "shared", path: "memory/b.md", base_version: 1 });
    await until(async () => !(await sources()).includes(`${ROOT}/b.md`), 15_000);

    await note("put", { layer: "shared", path: "memory/old.md", content: "# Moving\n\nThis note changes its name.", base_version: 0 });
    await until(async () => (await sources()).includes(`${ROOT}/old.md`), 15_000);
    await note("rename", { layer: "shared", path: "memory/old.md", new_path: "memory/new.md", base_version: 1 });
    await until(async () => (await sources()).includes(`${ROOT}/new.md`) && !(await sources()).includes(`${ROOT}/old.md`), 15_000);

    expect(await sources()).toEqual([`${ROOT}/a.md`, `${ROOT}/new.md`]);
    const health = (await checkHealth({ ...deps, follower }, SYSTEM_SCOPE)) as { follow: ReturnType<Follower["status"]> };
    const shown = health.follow.follows[0];
    expect(shown).toMatchObject({ layer: "shared", prefix: "memory/", collection: "memory", connected: true });
    expect(shown?.last_indexed?.source).toBe(`${ROOT}/new.md`);
    expect(shown?.last_indexed?.lag_ms).toBeLessThan(5000);
    expect(shown?.last_reconcile).toMatchObject({ failed: 0 });
    expect(shown?.last_event_at).toBeDefined();
    await until(async () => (await store.followCursor(health.follow.url, "shared")) === shown?.cursor && shown?.cursor !== undefined);
  }, 120_000);

  it("reads the changes made while it was stopped, resuming from the cursor it kept", async () => {
    const [running] = followers;
    await running?.stop();
    const url = followConfigFrom({ RAG_FOLLOW_FILE: followFile })?.url ?? "";
    const kept = await store.followCursor(url, "shared");
    expect(kept).toBeGreaterThan(0);

    const added = "# While stopped\n\nThis note was written while nothing was following.";
    await note("put", { layer: "shared", path: "memory/stopped.md", content: added, base_version: 0 });
    await note("archive", { layer: "shared", path: "memory/new.md", base_version: 1 });
    await note("put", { layer: "shared", path: "memory/a.md", content: "# Greenhouse\n\nRewritten while stopped.", base_version: 2 });
    expect(await store.followCursor(url, "shared")).toBe(kept);

    const again = make();
    again.start();
    await until(async () => (await indexedAs(`${ROOT}/stopped.md`, added)) && !(await sources()).includes(`${ROOT}/new.md`) && (await indexedAs(`${ROOT}/a.md`, "# Greenhouse\n\nRewritten while stopped.")), 20_000);
    expect(await sources()).toEqual([`${ROOT}/a.md`, `${ROOT}/stopped.md`]);
    await until(async () => ((await store.followCursor(url, "shared")) ?? 0) > (kept ?? 0));
  }, 120_000);

  it("finds a note changed with no event to read, by comparing", async () => {
    const [, running] = followers;
    // A note the stream never carried: its document is removed behind the follower's back, so only a comparison can find it.
    await store.removeDocuments(SYSTEM_SCOPE, "memory", [`${ROOT}/stopped.md`]);
    await running?.stop();
    const third = make();
    third.start();
    await until(async () => (await sources()).includes(`${ROOT}/stopped.md`), 20_000);
    await until(() => third.status().follows[0]?.last_reconcile?.indexed === 1);
    expect(third.status().follows[0]?.last_reconcile).toMatchObject({ indexed: 1, failed: 0 });
  }, 60_000);
});

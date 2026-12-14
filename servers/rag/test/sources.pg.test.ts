/**
 * Source kinds against a real Postgres with pgvector, opt-in as store.pg.test.ts is: a database made with the
 * tables an older version made, holding collections of every shape that version stored (paths, issue files,
 * legislation addresses, register names, a snapshot), migrated in place at start by a plan, as a server
 * upgraded on that database would. What it checks: each collection is migrated in one transaction, its chunk
 * ids made again from the new keys and its embeddings kept; a source the plan cannot map refuses that
 * collection alone; a second start changes nothing; a search without the new arguments answers as before;
 * and the columns become required once no collection is left without a kind.
 */
import { randomBytes } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { makeMigration, parseMigrationPlan } from "../src/app/migration.js";
import { SYSTEM_SCOPE } from "../src/app/systemScope.js";
import type { DocumentToStore, Store } from "../src/app/ports.js";
import { sourcesReport } from "../src/app/usecases/health.js";
import { chunkId } from "../src/domain/chunk.js";
import { GITHUB_ISSUE } from "../src/domain/sources/githubIssue.js";
import { parseWhere } from "../src/domain/sources/where.js";
import { makePool, poolConfigOf } from "../src/infra/database.js";
import { makeStore } from "../src/infra/store.js";
import { memoryStore } from "./memoryStore.js";

const adminUrl = inject("ragTestDatabaseUrl");
const DIMENSION = 4;
const unit = (i: number): number[] => Array.from({ length: DIMENSION }, (_, k) => (k === i ? 1 : 0));
const MODEL = "test/model@1";

type LegacyChunk = { readonly location: string; readonly body: string; readonly at: number };
type Legacy = { readonly name: string; readonly snapshot?: boolean; readonly documents: Readonly<Record<string, readonly LegacyChunk[]>> };

const FILES: Legacy = {
  name: "files",
  documents: {
    "/srv/docs/a.md": [
      { location: "Intro", body: "alpha text about the garden", at: 0 },
      // The same text at the same place twice: the second has an id of its own.
      { location: "Footer", body: "the same footer", at: 1 },
      { location: "Footer", body: "the same footer", at: 1 },
    ],
    "/srv/docs/sub/b.md": [{ location: "Body", body: "beta text about the boiler", at: 2 }],
  },
};
const LEGACY: readonly Legacy[] = [
  FILES,
  { ...FILES, name: "frozen", snapshot: true },
  { name: "issues", documents: { "/srv/issues/acme/widgets/12.md": [{ location: "Issue", body: "the widget breaks on start", at: 3 }] } },
  { name: "laws", documents: { "https://legislatie.just.ro/Public/DetaliiDocument/12345#art-2": [{ location: "Art. 2", body: "the law says this", at: 0 }] } },
  { name: "registry", documents: { "onrc/srl/infiintare": [{ location: "Steps", body: "register the company", at: 1 }] } },
  { name: "broken", documents: { "/srv/docs/c.md": [{ location: "C", body: "gamma text", at: 2 }], "notes/relative.md": [{ location: "R", body: "a relative name", at: 3 }] } },
  { name: "untouched", documents: { "/srv/docs/d.md": [{ location: "D", body: "delta text", at: 0 }] } },
];

const PLAN = JSON.stringify([
  { collection: "files", source_kind: "file", from: "/", to: "file:/" },
  { collection: "frozen", source_kind: "file", from: "/", to: "file:/" },
  { collection: "issues", source_kind: "github-issue", rule: "github-issue-path" },
  { collection: "laws", source_kind: "legislatie", rule: "legislatie-url" },
  { collection: "registry", source_kind: "onrc", from: "onrc/", to: "onrc:" },
  { collection: "broken", source_kind: "file", from: "/", to: "file:/" },
]);

/** Each source's key once its collection is migrated; a collection not named keeps its sources. */
const NEW_KEYS: Readonly<Record<string, (source: string) => string>> = {
  files: (source) => `file:${source}`,
  frozen: (source) => `file:${source}`,
  issues: () => "github-issue:acme/widgets#12",
  laws: () => "legislatie:12345/art-2",
  registry: () => "onrc:srl/infiintare",
};

/** The tables as a version before source kinds made them, with nothing of the kinds in them. */
const OLD_SCHEMA = [
  "CREATE EXTENSION IF NOT EXISTS vector",
  "CREATE EXTENSION IF NOT EXISTS unaccent",
  "CREATE TABLE rag_meta (key text PRIMARY KEY, value text NOT NULL)",
  `INSERT INTO rag_meta (key, value) VALUES ('dimension', '${DIMENSION}')`,
  `CREATE TABLE rag_collection (name text PRIMARY KEY, description text NOT NULL DEFAULT '', model text NOT NULL, dimension integer NOT NULL,
     created timestamptz NOT NULL DEFAULT now(), snapshot boolean NOT NULL DEFAULT false, provider text NOT NULL DEFAULT 'local',
     provider_model text NOT NULL DEFAULT '', provider_probe jsonb, spent_tokens bigint NOT NULL DEFAULT 0, spent_neurons double precision NOT NULL DEFAULT 0)`,
  `CREATE TABLE rag_document (collection text NOT NULL REFERENCES rag_collection (name) ON DELETE CASCADE, source text NOT NULL, sha256 text NOT NULL,
     size bigint NOT NULL, kind text NOT NULL, pages integer, extraction text NOT NULL DEFAULT '', indexed timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (collection, source))`,
  `CREATE TABLE rag_chunk (collection text NOT NULL, source text NOT NULL, id text NOT NULL, ordinal integer NOT NULL, location text NOT NULL, body text NOT NULL,
     embedding vector(${DIMENSION}) NOT NULL, fts tsvector NOT NULL, PRIMARY KEY (collection, id),
     FOREIGN KEY (collection, source) REFERENCES rag_document (collection, source) ON DELETE CASCADE)`,
];

/** The ids a document's chunks get under a key: a repeat of the same text at the same place is counted, in order. */
const idsFor = (source: string, chunks: readonly { readonly location: string; readonly body: string }[]): string[] => {
  const seen = new Map<string, number>();
  return chunks.map((c) => {
    const k = `${c.location}\n${c.body}`;
    const repeat = seen.get(k) ?? 0;
    seen.set(k, repeat + 1);
    return chunkId(source, c.location, c.body, repeat);
  });
};

type ChunkRow = { collection: string; source: string; id: string; ordinal: number; location: string; body: string; embedding: string };
type DocumentRowSql = { collection: string; source: string; source_kind: string | null; ref: string | null; source_version: string | null; origin: string | null };

describe.skipIf(adminUrl === "")("source kinds on Postgres", () => {
  const database = `rag_test_${randomBytes(6).toString("hex")}`;
  const url = (() => {
    if (adminUrl === "") return "";
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    return u.href;
  })();
  const pool = makePool({ RAG_DATABASE_URL: url });
  const sql = async <T extends pg.QueryResultRow>(text: string, values: readonly unknown[] = []): Promise<T[]> => (await (await pool()).query<T>(text, [...values])).rows;
  const chunkRows = () => sql<ChunkRow>("SELECT collection, source, id, ordinal, location, body, embedding::text AS embedding FROM rag_chunk ORDER BY collection, source COLLATE \"C\", ordinal");
  const documentRows = () => sql<DocumentRowSql>("SELECT collection, source, source_kind, ref, source_version, origin FROM rag_document ORDER BY collection, source COLLATE \"C\"");
  const nullable = async () =>
    (
      await sql<{ table_name: string; column_name: string; is_nullable: string }>(
        `SELECT table_name, column_name, is_nullable FROM information_schema.columns
         WHERE table_schema = current_schema() AND ((table_name = 'rag_collection' AND column_name = 'source_kind') OR (table_name = 'rag_document' AND column_name IN ('source_kind', 'ref')))
         ORDER BY table_name, column_name`,
      )
    ).map((r) => `${r.table_name}.${r.column_name} ${r.is_nullable}`);
  const now = () => new Date("2026-06-01T12:00:00Z");
  /** A server starting on the database: a store of its own and the plan applied once. */
  const start = async (): Promise<{ store: Store; status: ReturnType<ReturnType<typeof makeMigration>["status"]> }> => {
    const store = makeStore(pool);
    const migration = makeMigration({ deps: { store, now }, plan: parseMigrationPlan(PLAN, "/srv/rag/migration.json"), log: () => undefined });
    await migration.run();
    migration.stop();
    return { store, status: migration.status() };
  };
  let before: ChunkRow[] = [];

  beforeAll(async () => {
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`CREATE DATABASE ${database}`);
    } finally {
      await admin.end();
    }
    for (const statement of OLD_SCHEMA) await sql(statement);
    for (const legacy of LEGACY) {
      await sql("INSERT INTO rag_collection (name, model, dimension, snapshot) VALUES ($1, $2, $3, $4)", [legacy.name, MODEL, DIMENSION, legacy.snapshot === true]);
      for (const [source, chunks] of Object.entries(legacy.documents)) {
        await sql("INSERT INTO rag_document (collection, source, sha256, size, kind, extraction) VALUES ($1, $2, $3, 1, 'markdown', 'v2 eng')", [legacy.name, source, "0".repeat(64)]);
        const ids = idsFor(source, chunks);
        for (const [ordinal, c] of chunks.entries())
          await sql("INSERT INTO rag_chunk (collection, source, id, ordinal, location, body, embedding, fts) VALUES ($1, $2, $3, $4, $5, $6, $7::vector, to_tsvector('simple', $6))", [
            legacy.name,
            source,
            ids[ordinal],
            ordinal,
            c.location,
            c.body,
            JSON.stringify(unit(c.at)),
          ]);
      }
    }
    before = await chunkRows();
  }, 60_000);

  afterAll(async () => {
    await (await pool()).end();
    const admin = new pg.Pool(poolConfigOf(adminUrl, undefined));
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }, 60_000);

  it("searches a legacy collection as it always did, before it is migrated", async () => {
    const store = makeStore(pool);
    const [hit] = await store.nearest(SYSTEM_SCOPE, { collections: ["files"] }, unit(0), 1);
    expect(before.find((c) => c.collection === "files" && c.id === hit?.id)?.body).toBe("alpha text about the garden");
    expect((await store.collectionInfos(SYSTEM_SCOPE)).every((c) => c.source_kind === null)).toBe(true);
    // Upgraded in place, and loose while collections without a kind remain.
    expect(await nullable()).toEqual(["rag_collection.source_kind YES", "rag_document.ref YES", "rag_document.source_kind YES"]);
  });

  it("migrates each collection of the plan in place, keeping every embedding, and refuses the one a source of which it cannot map", async () => {
    const searchedBefore = await makeStore(pool).nearest(SYSTEM_SCOPE, { collections: ["files"] }, unit(1), 3);
    const bodiesBefore = searchedBefore.map((h) => [before.find((c) => c.collection === "files" && c.id === h.id)?.body, h.value]);
    const { store, status } = await start();
    expect(status.entries.map((e) => [e.collection, e.status])).toEqual([
      ["files", "migrated"],
      ["frozen", "migrated"],
      ["issues", "migrated"],
      ["laws", "migrated"],
      ["registry", "migrated"],
      ["broken", "failed"],
    ]);
    expect(status.entries[0]).toMatchObject({ documents: 2, chunks: 4 });
    const broken = status.entries.find((e) => e.collection === "broken");
    expect(broken?.status === "failed" ? broken.error : "").toMatch(/1 of the 2 sources cannot be given a file reference; the first, "notes\/relative.md"/u);

    const documents = await documentRows();
    const of = (collection: string) => documents.filter((d) => d.collection === collection).map((d) => [d.source, d.source_kind, d.ref, d.source_version, d.origin]);
    expect(of("files")).toEqual([
      ["file:/srv/docs/a.md", "file", "file:/srv/docs/a.md", null, "/srv/docs/a.md"],
      ["file:/srv/docs/sub/b.md", "file", "file:/srv/docs/sub/b.md", null, "/srv/docs/sub/b.md"],
    ]);
    expect(of("frozen")).toEqual(of("files"));
    expect(of("issues")).toEqual([["github-issue:acme/widgets#12", "github-issue", "github-issue:acme/widgets#12", null, "/srv/issues/acme/widgets/12.md"]]);
    // A kind with intervals: the bare reference until a feeder writes its first version.
    expect(of("laws")).toEqual([["legislatie:12345/art-2", "legislatie", "legislatie:12345/art-2", null, null]]);
    expect(of("registry")).toEqual([["onrc:srl/infiintare", "onrc", "onrc:srl/infiintare", null, null]]);
    // The refused collection and the one the plan does not name are as they were.
    expect(of("broken")).toEqual([
      ["/srv/docs/c.md", null, null, null, null],
      ["notes/relative.md", null, null, null, null],
    ]);
    expect(of("untouched")).toEqual([["/srv/docs/d.md", null, null, null, null]]);

    // Every chunk under its new key, its id made again from it, its embedding and text the ones it had.
    const after = await chunkRows();
    expect(after).toHaveLength(before.length);
    for (const legacy of LEGACY) {
      for (const [source, chunks] of Object.entries(legacy.documents)) {
        const key = NEW_KEYS[legacy.name]?.(source) ?? source;
        const rows = after.filter((c) => c.collection === legacy.name && c.source === key);
        expect(rows.map((c) => c.id), `${legacy.name} ${source}`).toEqual(idsFor(key, chunks));
        const old = before.filter((c) => c.collection === legacy.name && c.source === source);
        expect(rows.map((c) => [c.ordinal, c.location, c.body, c.embedding])).toEqual(old.map((c) => [c.ordinal, c.location, c.body, c.embedding]));
      }
    }

    // A search without the new arguments finds the same passages with the same scores.
    const searchedAfter = await store.nearest(SYSTEM_SCOPE, { collections: ["files"] }, unit(1), 3);
    expect(searchedAfter.map((h) => [after.find((c) => c.collection === "files" && c.id === h.id)?.body, h.value])).toEqual(bodiesBefore);
    // index_path's prune and remove_source still find the documents by the path they were read from.
    expect(await store.removeSources(SYSTEM_SCOPE, "frozen", "/srv/docs/sub")).toBe(1);
    // Two collections are left without a kind, so the columns stay loose.
    expect(await nullable()).toEqual(["rag_collection.source_kind YES", "rag_document.ref YES", "rag_document.source_kind YES"]);
    expect(sourcesReport(await store.verification(SYSTEM_SCOPE), now()).problems).toEqual([
      "collection broken has no source kind: it was made before kinds and is not migrated (RAG_SOURCE_MIGRATION_FILE)",
      "collection untouched has no source kind: it was made before kinds and is not migrated (RAG_SOURCE_MIGRATION_FILE)",
    ]);
  });

  it("changes nothing at the next start", async () => {
    const chunks = await chunkRows();
    const documents = await documentRows();
    const { status } = await start();
    expect(status.entries.map((e) => [e.collection, e.status])).toEqual([
      ["files", "already"],
      ["frozen", "already"],
      ["issues", "already"],
      ["laws", "already"],
      ["registry", "already"],
      ["broken", "failed"],
    ]);
    expect(await chunkRows()).toEqual(chunks);
    expect(await documentRows()).toEqual(documents);
  });

  it("gives the first version a feeder writes the migrated document's chunks, keeping their embeddings", async () => {
    const store = makeStore(pool);
    const ref = "legislatie:12345/art-2";
    const old = (await chunkRows()).filter((c) => c.collection === "laws");
    expect(await store.adoptUnversioned(SYSTEM_SCOPE, "laws", ref, `${ref}@2024-01-01`)).toBe(true);
    expect(await store.adoptUnversioned(SYSTEM_SCOPE, "laws", ref, `${ref}@2024-01-01`)).toBe(false);
    const adopted = (await chunkRows()).filter((c) => c.collection === "laws");
    expect(adopted.map((c) => [c.source, c.id, c.embedding])).toEqual(old.map((c) => [`${ref}@2024-01-01`, idsFor(`${ref}@2024-01-01`, [c])[0], c.embedding]));
  });

  it("requires a kind and a reference of every collection and document once none is left without", async () => {
    await sql("DELETE FROM rag_document WHERE collection = 'broken' AND source = 'notes/relative.md'");
    const store = makeStore(pool);
    await store.dropCollection(SYSTEM_SCOPE, "untouched");
    const { status } = await start();
    expect(status.entries.find((e) => e.collection === "broken")).toMatchObject({ status: "migrated", documents: 1, chunks: 1 });
    expect(await nullable()).toEqual(["rag_collection.source_kind NO", "rag_document.ref NO", "rag_document.source_kind NO"]);
    expect(sourcesReport(await store.verification(SYSTEM_SCOPE), now()).problems).toEqual([]);
    // A document of another kind than its collection's cannot be stored by any write.
    await expect(sql("UPDATE rag_document SET source_kind = 'notes', ref = 'notes:shared/x.md' WHERE collection = 'files'")).rejects.toThrow();
    await expect(sql("UPDATE rag_document SET ref = 'notes:shared/x.md' WHERE collection = 'files'")).rejects.toThrow(/rag_document_ref_kind/u);
  });

  it("filters by metadata in SQL as the in-memory store does", async () => {
    const memory = memoryStore();
    const stores = [makeStore(pool), memory];
    const issue = (number: number, state: string, updated: string, labels: readonly string[]): DocumentToStore => ({
      source: `github-issue:acme/widgets#${number}`,
      source_kind: "github-issue",
      ref: `github-issue:acme/widgets#${number}`,
      version: updated,
      meta: { repo: "acme/widgets", number, state, created: "2026-01-01T00:00:00.000Z", updated, labels },
      sha256: "0".repeat(64),
      size: 1,
      kind: "markdown",
      pages: undefined,
      extraction: "v2 eng",
    });
    const issues = [issue(1, "open", "2026-03-01T00:00:00.000Z", ["bug"]), issue(2, "closed", "2026-04-01T00:00:00.000Z", ["bug", "ui"]), issue(3, "open", "2026-05-01T00:00:00.000Z", [])];
    for (const s of stores) {
      await s.ensureSchema(DIMENSION);
      await s.createCollection(SYSTEM_SCOPE, { name: "tracker", description: "", source_kind: "github-issue", model: MODEL, dimension: DIMENSION, provider: "local", provider_model: MODEL });
      for (const [i, d] of issues.entries()) await s.saveDocument(SYSTEM_SCOPE, "tracker", d, [{ id: `c${i}`, ordinal: 0, location: "Issue", body: `issue number ${i}`, embedding: unit(i) }]);
    }
    const scope = [{ collection: "tracker", kind: GITHUB_ISSUE }];
    const wheres = [
      { state: "open" },
      { labels: { contains: "bug" } },
      { state: { in: ["open", "closed"] }, number: { gte: 2 } },
      { updated: { gte: "2026-03-15T00:00:00Z", lt: "2026-05-01T00:00:00Z" } },
      { updated: { gte: "2026-03-15", lt: "2026-05-01" } },
      { updated: { in: ["2026-03-01", "2026-05-01T00:00:00Z"] } },
      { labels: { contains: "bug" }, state: "open" },
    ];
    for (const where of wheres) {
      const parsed = parseWhere(where, scope);
      if (!parsed.ok) throw new Error(parsed.error);
      const answers = await Promise.all(
        stores.map(async (s) => {
          const hits = await s.nearest(SYSTEM_SCOPE, { collections: ["tracker"], filter: { conditions: parsed.value } }, unit(0), 10);
          const listed = await s.documents(SYSTEM_SCOPE, "tracker", { filter: { conditions: parsed.value }, limit: 10, offset: 0 });
          return { hits: hits.map((h) => h.id).sort(), listed: listed.rows.map((r) => r.source), total: listed.total };
        }),
      );
      expect(answers[0], JSON.stringify(where)).toEqual(answers[1]);
      expect(answers[0]?.total, JSON.stringify(where)).toBeGreaterThan(0);
      expect(answers[0]?.total, JSON.stringify(where)).toBeLessThan(issues.length);
    }
  });
});

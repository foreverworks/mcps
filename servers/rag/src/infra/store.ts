import { createHash } from "node:crypto";
import type pg from "pg";

import type {
  ChunkToStore,
  ChunkWithDocument,
  CollectionInfo,
  CollectionRow,
  DescriptionToStore,
  DocumentInfo,
  DocumentRow,
  ExportedDocument,
  Hit,
  MigrationOutcome,
  SaveResult,
  SearchScope,
  Store,
  StoredChunk,
  Verification,
} from "../app/ports.js";
import { chunkId } from "../domain/chunk.js";
import { asAppError, fail, inputError, type AppError } from "../domain/errors.js";
import type { ProbeResult } from "../domain/provider.js";
import { adminRefusal, PARTITIONED_KINDS, partitionPrefixes, partitionRefusal, readable, type Scope, writeRefusal } from "../domain/scope.js";
import type { Meta } from "../domain/sources/kind.js";
import type { DocumentFilter } from "../domain/sources/where.js";
import type { ChunkRef } from "../domain/similar.js";
import type { Pool } from "./database.js";

/**
 * The index in Postgres with pgvector: collections, the documents in each
 * (one per source path, with the sha256 that makes a re-run incremental) and
 * their chunks, each with its embedding and a full-text vector with accents
 * removed (GIN). Every name is prefixed rag_ so the tables can share a database.
 *
 * Each collection has an HNSW index of its own (cosine), partial on its name, as
 * pgvector advises for a filter of few values: collections embedded by different
 * models share the table but never a graph, whose neighbours would otherwise be
 * vectors from another model's space, and a search reads only its collection's
 * graph. Tables made by an older version had one index for every collection
 * (rag_chunk_embedding); ensureIndex builds a collection's own and drops that
 * one once no collection needs it.
 *
 * `vector` must already exist in the database, or the role must be allowed to
 * create it: pgvector is not a trusted extension, so it is usually created by
 * the database's administrator. `unaccent` is trusted, and the database owner
 * creates it here.
 */

const vectorText = (v: readonly number[]): string => `[${v.join(",")}]`;

const asDatabaseError = (thrown: unknown): never => {
  const e = thrown as { message?: unknown; code?: unknown };
  const message = typeof e.message === "string" ? e.message : String(thrown);
  return fail(typeof e.code === "string" ? { kind: "database", message, code: e.code } : { kind: "database", message });
};

/** Runs a query, mapping a driver failure to this server's database error. */
const query = async <R extends pg.QueryResultRow>(db: Pool | pg.PoolClient, text: string, values: readonly unknown[] = []): Promise<pg.QueryResult<R>> => {
  try {
    return await db.query<R>(text, values as unknown[]);
  } catch (thrown) {
    // Ours already (a failure inside a callback): keep it.
    if (typeof thrown === "object" && thrown !== null && "kind" in thrown) throw thrown;
    return asDatabaseError(thrown);
  }
};

const inTransaction = async <T>(pool: Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (thrown) {
    return asDatabaseError(thrown);
  }
  try {
    await query(client, "BEGIN");
    const out = await work(client);
    await query(client, "COMMIT");
    return out;
  } catch (thrown) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw thrown;
  } finally {
    client.release();
  }
};

/** A constraint added once, by name: ALTER TABLE has no IF NOT EXISTS for one. */
const constraint = (table: string, name: string, definition: string): string =>
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${name}') THEN ALTER TABLE ${table} ADD CONSTRAINT ${name} ${definition}; END IF; END $$`;

/**
 * Columns that tables made by an older version lack, added in place: where a
 * collection's chunks are embedded (local, which is what embedded them before
 * providers existed) and what a remote provider has cost it; the kind of source
 * a collection holds (null for one made before kinds, until it is migrated) and
 * each document's description by that kind (domain/sources). A document's kind
 * must be its collection's (the foreign key on both columns), and its reference
 * must name that kind, so no write of any path can store another kind's
 * document; the key stays (collection, source), source being the reference or
 * `<ref>@<version>` for a kind with intervals.
 */
const UPGRADES: readonly string[] = [
  "ALTER TABLE rag_collection ADD COLUMN IF NOT EXISTS snapshot boolean NOT NULL DEFAULT false",
  "ALTER TABLE rag_collection ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'local'",
  "ALTER TABLE rag_collection ADD COLUMN IF NOT EXISTS provider_model text NOT NULL DEFAULT ''",
  "ALTER TABLE rag_collection ADD COLUMN IF NOT EXISTS provider_probe jsonb",
  "ALTER TABLE rag_collection ADD COLUMN IF NOT EXISTS spent_tokens bigint NOT NULL DEFAULT 0",
  "ALTER TABLE rag_collection ADD COLUMN IF NOT EXISTS spent_neurons double precision NOT NULL DEFAULT 0",
  "ALTER TABLE rag_collection ADD COLUMN IF NOT EXISTS source_kind text",
  "CREATE UNIQUE INDEX IF NOT EXISTS rag_collection_kind ON rag_collection (name, source_kind)",
  "ALTER TABLE rag_document ADD COLUMN IF NOT EXISTS source_kind text",
  "ALTER TABLE rag_document ADD COLUMN IF NOT EXISTS ref text",
  "ALTER TABLE rag_document ADD COLUMN IF NOT EXISTS source_version text",
  "ALTER TABLE rag_document ADD COLUMN IF NOT EXISTS meta jsonb NOT NULL DEFAULT '{}'",
  "ALTER TABLE rag_document ADD COLUMN IF NOT EXISTS valid_from date",
  "ALTER TABLE rag_document ADD COLUMN IF NOT EXISTS valid_to date",
  "ALTER TABLE rag_document ADD COLUMN IF NOT EXISTS verified timestamptz",
  "ALTER TABLE rag_document ADD COLUMN IF NOT EXISTS origin text",
  constraint("rag_document", "rag_document_kind", "FOREIGN KEY (collection, source_kind) REFERENCES rag_collection (name, source_kind) ON DELETE CASCADE"),
  constraint("rag_document", "rag_document_ref_kind", "CHECK (ref IS NULL OR (source_kind IS NOT NULL AND left(ref, length(source_kind) + 1) = source_kind || ':'))"),
  "CREATE INDEX IF NOT EXISTS rag_document_meta ON rag_document USING gin (meta)",
  "CREATE INDEX IF NOT EXISTS rag_document_ref ON rag_document (collection, ref)",
];

/**
 * The strict end state: once no collection is left without a kind, the kind and the reference are required of
 * every collection and document. Read first, as setting them takes the tables' strongest lock.
 */
const tighten = async (db: Pool | pg.PoolClient): Promise<void> => {
  const state = await query<{ legacy: boolean; loose: boolean }>(
    db,
    `SELECT EXISTS (SELECT 1 FROM rag_collection WHERE source_kind IS NULL) AS legacy,
            EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = current_schema() AND ((table_name = 'rag_collection' AND column_name = 'source_kind')
                       OR (table_name = 'rag_document' AND column_name IN ('source_kind', 'ref'))) AND is_nullable = 'YES') AS loose`,
  );
  const row = state.rows[0];
  if (row === undefined || row.legacy || !row.loose) return;
  await query(db, "ALTER TABLE rag_collection ALTER COLUMN source_kind SET NOT NULL");
  await query(db, "ALTER TABLE rag_document ALTER COLUMN source_kind SET NOT NULL, ALTER COLUMN ref SET NOT NULL");
};

const schemaSql = (dimension: number): readonly string[] => [
  "CREATE EXTENSION IF NOT EXISTS vector",
  "CREATE EXTENSION IF NOT EXISTS unaccent",
  "CREATE TABLE IF NOT EXISTS rag_meta (key text PRIMARY KEY, value text NOT NULL)",
  `INSERT INTO rag_meta (key, value) VALUES ('dimension', '${dimension}') ON CONFLICT (key) DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS rag_collection (
     name text PRIMARY KEY, description text NOT NULL DEFAULT '', model text NOT NULL,
     dimension integer NOT NULL, created timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS rag_document (
     collection text NOT NULL REFERENCES rag_collection (name) ON DELETE CASCADE,
     source text NOT NULL, sha256 text NOT NULL, size bigint NOT NULL, kind text NOT NULL, pages integer,
     extraction text NOT NULL DEFAULT '', indexed timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (collection, source))`,
  // A table made without the column gets '', which no extraction key equals, so each document is read once more.
  "ALTER TABLE rag_document ADD COLUMN IF NOT EXISTS extraction text NOT NULL DEFAULT ''",
  `CREATE TABLE IF NOT EXISTS rag_chunk (
     collection text NOT NULL, source text NOT NULL, id text NOT NULL, ordinal integer NOT NULL,
     location text NOT NULL, body text NOT NULL, embedding vector(${dimension}) NOT NULL, fts tsvector NOT NULL,
     PRIMARY KEY (collection, id),
     FOREIGN KEY (collection, source) REFERENCES rag_document (collection, source) ON DELETE CASCADE)`,
  ...UPGRADES,
  "CREATE INDEX IF NOT EXISTS rag_chunk_fts ON rag_chunk USING gin (fts)",
  "CREATE INDEX IF NOT EXISTS rag_chunk_document ON rag_chunk (collection, source, ordinal)",
];

/** Where a followed notes feed's cursor is kept: the last event handled, per feed address and layer. */
const FOLLOW_TABLE = `CREATE TABLE IF NOT EXISTS rag_follow_cursor (
  feed text NOT NULL, layer text NOT NULL, cursor bigint NOT NULL, updated timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (feed, layer))`;

/** The index every collection shared before each had its own. */
const SHARED_INDEX = "rag_chunk_embedding";

/**
 * A collection's own vector index: its name hashed, as the collection name may be 63 characters with
 * dashes; Postgres's md5 of the name gives the same, which the status query relies on.
 */
const indexOf = (collection: string): string => `rag_hnsw_${createHash("md5").update(collection).digest("hex").slice(0, 16)}`;

/** A collection name inside DDL, which takes no parameters; names are checked to [a-z0-9_-] before they get here. */
const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`;

const indexSql = (collection: string, concurrently: boolean): string =>
  `CREATE INDEX ${concurrently ? "CONCURRENTLY " : ""}IF NOT EXISTS ${indexOf(collection)} ON rag_chunk USING hnsw (embedding vector_cosine_ops) WHERE collection = ${literal(collection)}`;

/** Whether an index exists and is usable: a concurrent build that failed leaves one marked invalid. */
const INDEX_STATE = "SELECT i.indisvalid AS valid FROM pg_class x JOIN pg_index i ON i.indexrelid = x.oid WHERE x.relname = $1";

/**
 * A condition in SQL with its parameters numbered from `next`: the values always go as parameters, field names
 * too, as only the kinds' own field names get this far (domain/sources/where.ts).
 */
type Sql = { readonly text: string; readonly values: readonly unknown[] };

/** Sources that start with one of the prefixes: `left(source, length(prefix)) = prefix`, not LIKE, as a path may hold % and _. */
const prefixSql = (column: string, prefixes: readonly string[] | undefined, next: number): Sql | undefined =>
  prefixes === undefined || prefixes.length === 0
    ? undefined
    : { text: `(${prefixes.map((_, i) => `left(${column}, length($${next + i}::text)) = $${next + i}::text`).join(" OR ")})`, values: prefixes };

/** A document filter over the document alias `d`: each condition of `where`, and the day for kinds with intervals. */
const filterSql = (filter: DocumentFilter, next: number): Sql => {
  const parts: string[] = [];
  const values: unknown[] = [];
  const param = (value: unknown): string => {
    values.push(value);
    return `$${next + values.length - 1}`;
  };
  for (const c of filter.conditions) {
    switch (c.op) {
      case "eq":
        parts.push(`d.meta @> ${param(JSON.stringify({ [c.field]: c.value }))}::jsonb`);
        break;
      case "contains":
        parts.push(`d.meta @> ${param(JSON.stringify({ [c.field]: [c.value] }))}::jsonb`);
        break;
      case "in":
        parts.push(`(d.meta ->> ${param(c.field)}::text) = ANY(${param(c.values.map(String))}::text[])`);
        break;
      case "range": {
        // Dates and instants are stored in one form each (domain/sources/document.ts), so their bytes order as their time does.
        const field = param(c.field);
        const value = c.type === "int" ? `(d.meta ->> ${field}::text)::numeric` : `(d.meta ->> ${field}::text) COLLATE "C"`;
        const bound = (v: string | number) => (c.type === "int" ? `${param(v)}::numeric` : `${param(String(v))}::text COLLATE "C"`);
        if (c.gte !== undefined) parts.push(`${value} >= ${bound(c.gte)}`);
        if (c.gt !== undefined) parts.push(`${value} > ${bound(c.gt)}`);
        if (c.lte !== undefined) parts.push(`${value} <= ${bound(c.lte)}`);
        if (c.lt !== undefined) parts.push(`${value} < ${bound(c.lt)}`);
        break;
      }
    }
  }
  if (filter.asOf !== undefined) {
    const day = param(filter.asOf);
    // A document with no interval (a kind without them, or one migrated and not described yet) is read on any day.
    parts.push(`(d.valid_from IS NULL OR d.valid_from <= ${day}::date) AND (d.valid_to IS NULL OR ${day}::date < d.valid_to)`);
  }
  return { text: parts.length === 0 ? "true" : parts.join(" AND "), values };
};

/** The conditions of a search scope on chunks (alias `c`) past the collection, with their parameters numbered from `next`. */
const scopeSql = (scope: Pick<SearchScope, "sourcePrefixes" | "filter">, next: number): Sql => {
  const prefix = prefixSql("c.source", scope.sourcePrefixes, next);
  const after = next + (prefix?.values.length ?? 0);
  const filter = scope.filter === undefined ? undefined : filterSql(scope.filter, after);
  const parts = [
    ...(prefix === undefined ? [] : [prefix.text]),
    ...(filter === undefined ? [] : [`EXISTS (SELECT 1 FROM rag_document d WHERE d.collection = c.collection AND d.source = c.source AND ${filter.text})`]),
  ];
  return { text: parts.map((p) => ` AND ${p}`).join(""), values: [...(prefix?.values ?? []), ...(filter?.values ?? [])] };
};

/** A LIKE pattern matching what starts with `prefix`: its \\, % and _ escaped (backslash is LIKE's escape character). */
const likePrefix = (prefix: string): string => `${prefix.replace(/[\\%_]/gu, "\\$&")}%`;

/**
 * What a scope lets a statement read (or, with `grant` write, change) of rows whose collection and key are the
 * columns `collection` and `source` of `alias`: the collections it reads (or writes), and in a collection whose
 * kind is partitioned (domain/sources/kind.ts) only the keys of the partitions it sees (or writes). Each condition starts
 * with AND; its values are pushed onto `values` and numbered after what is there. Empty for a scope that sees
 * everything, so an administrator's query is the query it always was.
 */
const access = (scope: Scope, alias: string, values: unknown[], grant: "read" | "write" = "read"): string => {
  const param = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };
  const parts: string[] = [];
  const allowed = grant === "read" ? readable(scope) : scope.write;
  if (!allowed.all) parts.push(`${alias}.collection = ANY(${param([...allowed.names])}::text[])`);
  const prefixes = partitionPrefixes(scope, grant);
  if (prefixes !== undefined) {
    const kinds = param(PARTITIONED_KINDS.map((k) => k.name));
    parts.push(
      `(NOT EXISTS (SELECT 1 FROM rag_collection pc WHERE pc.name = ${alias}.collection AND pc.source_kind = ANY(${kinds}::text[])) OR ${alias}.source LIKE ANY(${param(prefixes.map(likePrefix))}::text[]))`,
    );
  }
  return parts.map((p) => ` AND ${p}`).join("");
};

/** The collections a scope reads, as a condition on the collection name column `column`. */
const collectionAccess = (scope: Scope, column: string, values: unknown[]): string => {
  const allowed = readable(scope);
  if (allowed.all) return "";
  values.push([...allowed.names]);
  return ` AND ${column} = ANY($${values.length}::text[])`;
};

/** Refuses a write the scope may not make to a collection: not_found when it cannot read it, forbidden when it only reads it. */
const requireWrite = (scope: Scope, collection: string): void => {
  const refused = writeRefusal(scope, collection);
  if (refused !== undefined) fail(refused);
};

/** Refuses what only an administrator does. */
const requireAdmin = (scope: Scope, what: string): void => {
  const refused = adminRefusal(scope, what);
  if (refused !== undefined) fail(refused);
};

/** Refuses a write of a document in a partition the scope does not see. */
const requirePartition = (scope: Scope, d: { readonly source_kind: string; readonly ref: string }): void => {
  const refused: AppError | undefined = partitionRefusal(scope, d.source_kind, d.ref);
  if (refused !== undefined) fail(refused);
};

type InfoSql = { source_kind: string | null; ref: string | null; source_version: string | null; meta: Meta | null; valid_from: string | null; valid_to: string | null };

const INFO_COLUMNS = "d.source_kind, d.ref, d.source_version, d.meta, d.valid_from::text AS valid_from, d.valid_to::text AS valid_to";

const infoOf = (r: InfoSql): DocumentInfo => ({
  ...(r.source_kind === null ? {} : { source_kind: r.source_kind }),
  ...(r.ref === null ? {} : { ref: r.ref }),
  ...(r.source_version === null ? {} : { version: r.source_version }),
  meta: r.meta ?? {},
  ...(r.valid_from === null ? {} : { valid_from: r.valid_from }),
  ...(r.valid_to === null ? {} : { valid_to: r.valid_to }),
});

type DocumentSql = InfoSql & {
  source: string;
  sha256: string;
  size: string;
  kind: string;
  pages: number | null;
  extraction: string;
  indexed: Date;
  verified: Date | null;
  origin: string | null;
  chunks: string;
};

const documentOf = (r: DocumentSql): DocumentRow => ({
  source: r.source,
  ...infoOf(r),
  sha256: r.sha256,
  size: Number(r.size),
  kind: r.kind,
  pages: r.pages ?? undefined,
  extraction: r.extraction,
  chunks: Number(r.chunks),
  indexed: r.indexed.toISOString(),
  ...(r.verified === null ? {} : { verified: r.verified.toISOString() }),
  ...(r.origin === null ? {} : { origin: r.origin }),
});

const COLLECTION_COLUMNS = "c.name, c.description, c.source_kind, c.model, c.dimension, c.created, c.provider, c.provider_model, c.provider_probe, c.spent_tokens, c.spent_neurons, c.snapshot";

type CollectionSql = {
  snapshot: boolean;
  name: string;
  description: string;
  source_kind: string | null;
  model: string;
  dimension: number;
  created: Date;
  provider: string;
  provider_model: string;
  provider_probe: ProbeResult | null;
  spent_tokens: string;
  spent_neurons: number;
};

const collectionOf = (r: CollectionSql): CollectionInfo => ({
  ...(r.snapshot ? { snapshot: true as const } : {}),
  name: r.name,
  description: r.description,
  source_kind: r.source_kind,
  model: r.model,
  dimension: r.dimension,
  created: r.created.toISOString(),
  provider: r.provider === "cloudflare" ? "cloudflare" : "local",
  // A collection recorded without a provider model was embedded by the local model.
  provider_model: r.provider_model === "" ? r.model : r.provider_model,
  ...(r.provider_probe === null ? {} : { provider_probe: r.provider_probe }),
  spent_tokens: Number(r.spent_tokens),
  spent_neurons: Number(r.spent_neurons),
});

const DOCUMENT_COLUMNS = `d.source, d.sha256, d.size, d.kind, d.pages, d.extraction, d.indexed, d.verified, d.origin, ${INFO_COLUMNS},
  (SELECT count(*) FROM rag_chunk k WHERE k.collection = d.collection AND k.source = d.source) AS chunks`;

type ChunkSql = { collection: string; source: string; id: string; ordinal: number; location: string; body: string };

/** Documents renamed per batch of a migration: their chunks' texts are read to make the new ids. */
const RENAME_BATCH = 500;

/** One document to give a new key, kind and reference; `origin` is kept when not given. */
type Rename = { readonly from: string; readonly to: string; readonly sourceKind: string; readonly ref: string; readonly origin?: string | undefined };

/**
 * Renames documents of a collection, in the transaction of `client`: each one's row copied under its new key,
 * every chunk moved to it with its id made again by `chunkId` for that key (the same location, text and
 * repeat, counted in reading order as chunkDocument counts them), the embedding untouched, and the old row
 * removed. A chunk id is unique in its collection, and the new ones hash the new key, so none collides.
 */
const renameDocuments = async (client: pg.PoolClient, collection: string, renames: readonly Rename[]): Promise<number> => {
  let moved = 0;
  for (let i = 0; i < renames.length; i += RENAME_BATCH) {
    const batch = renames.slice(i, i + RENAME_BATCH);
    const same = batch.filter((r) => r.from === r.to);
    const other = batch.filter((r) => r.from !== r.to);
    if (same.length > 0)
      await query(
        client,
        `UPDATE rag_document d SET source_kind = u.kind, ref = u.ref, origin = coalesce(u.origin, d.origin)
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS u(source, kind, ref, origin) WHERE d.collection = $1 AND d.source = u.source`,
        [collection, same.map((r) => r.from), same.map((r) => r.sourceKind), same.map((r) => r.ref), same.map((r) => r.origin ?? null)],
      );
    if (other.length === 0) continue;
    const from = other.map((r) => r.from);
    await query(
      client,
      `INSERT INTO rag_document (collection, source, sha256, size, kind, pages, extraction, indexed, source_kind, ref, source_version, meta, valid_from, valid_to, verified, origin)
       SELECT d.collection, u.target, d.sha256, d.size, d.kind, d.pages, d.extraction, d.indexed, u.kind, u.ref, d.source_version, d.meta, d.valid_from, d.valid_to, d.verified, coalesce(u.origin, d.origin)
       FROM rag_document d JOIN unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS u(source, target, kind, ref, origin) ON d.source = u.source
       WHERE d.collection = $1`,
      [collection, from, other.map((r) => r.to), other.map((r) => r.sourceKind), other.map((r) => r.ref), other.map((r) => r.origin ?? null)],
    );
    const chunks = await query<{ source: string; id: string; location: string; body: string }>(
      client,
      "SELECT source, id, location, body FROM rag_chunk WHERE collection = $1 AND source = ANY($2::text[]) ORDER BY source, ordinal, id",
      [collection, from],
    );
    const target = new Map(other.map((r) => [r.from, r.to]));
    const seen = new Map<string, number>();
    const oldIds: string[] = [];
    const newIds: string[] = [];
    const sources: string[] = [];
    for (const c of chunks.rows) {
      const to = target.get(c.source) ?? c.source;
      const key = `${c.source}\u0000${c.location}\n${c.body}`;
      const repeat = seen.get(key) ?? 0;
      seen.set(key, repeat + 1);
      oldIds.push(c.id);
      newIds.push(chunkId(to, c.location, c.body, repeat));
      sources.push(to);
    }
    if (oldIds.length > 0)
      await query(
        client,
        `UPDATE rag_chunk c SET source = u.source, id = u.new_id FROM unnest($2::text[], $3::text[], $4::text[]) AS u(old_id, new_id, source)
         WHERE c.collection = $1 AND c.id = u.old_id`,
        [collection, oldIds, newIds, sources],
      );
    moved += oldIds.length;
    await query(client, "DELETE FROM rag_document WHERE collection = $1 AND source = ANY($2::text[])", [collection, from]);
  }
  return moved;
};

/** Refuses a version whose interval shares a day with another stored version of its reference; under the reference's lock. */
const refuseOverlap = async (client: pg.PoolClient, collection: string, source: string, d: Pick<DescriptionToStore, "ref" | "valid_from" | "valid_to">): Promise<void> => {
  if (d.valid_from === undefined) return;
  await query(client, "SELECT pg_advisory_xact_lock(hashtext($1), hashtext('ref:' || $2))", [collection, d.ref]);
  const clash = await query<{ source: string; valid_from: string; valid_to: string | null }>(
    client,
    `SELECT source, valid_from::text AS valid_from, valid_to::text AS valid_to FROM rag_document
     WHERE collection = $1 AND ref = $2 AND source <> $3 AND valid_from IS NOT NULL AND daterange(valid_from, valid_to) && daterange($4::date, $5::date) LIMIT 1`,
    [collection, d.ref, source, d.valid_from, d.valid_to ?? null],
  );
  const other = clash.rows[0];
  if (other !== undefined)
    fail(
      inputError(
        `${source} is valid from ${d.valid_from}${d.valid_to === undefined ? " on" : ` to ${d.valid_to}`}, which overlaps ${other.source} (from ${other.valid_from}${other.valid_to === null ? " on" : ` to ${other.valid_to}`}): versions of one reference never overlap; give the older one its valid_to first`,
      ),
    );
};

/** How long the full-text half of a search may take before it is left out. */
const MATCH_TIMEOUT_MS = 5000;

/**
 * How long `similar` may run before it is cancelled (SQLSTATE 57014). Its 64 probes use the collection's
 * HNSW index; a collection without a valid one, or a call that finds thousands of documents, would hold one
 * of the pool's four connections for minutes and stall `search` behind it.
 */
const SIMILAR_TIMEOUT_MS = 15_000;

/** New chunks per INSERT: one statement for a whole long document would carry hundreds of MB of vectors as one parameter. */
const INSERT_BATCH = 256;

/**
 * Settings for the nearest-neighbour queries of the transaction they run in. A source filter applied after
 * an HNSW scan can leave fewer rows than asked; pgvector 0.8's iterative scan keeps reading the index until
 * the limit is met.
 */
const tuneHnsw = async (client: pg.PoolClient): Promise<void> => {
  await query(client, "SET LOCAL hnsw.ef_search = 100");
  await query(client, "SET LOCAL hnsw.iterative_scan = relaxed_order");
};

/** The SQL condition for "this chunk is one of the compared ones" (domain/similar.ts, samplePositions) given its position and its document's chunk count. */
const sampled = (position: string, count: string): string =>
  `${count} <= $4::int OR EXISTS (SELECT 1 FROM generate_series(0, $4::int - 1) AS k WHERE (2 * k * (${count} - 1) + $4::int - 1) / (2 * ($4::int - 1)) = ${position})`;

/** A copy of a stored vector that lives in the row itself: see `similar` below for why. */
const flat = (column: string): string => `subvector(${column}, 1, vector_dims(${column}))`;

/**
 * `similar`, in one statement, for the parameters (and, for a partial scope, its conditions on the source's own
 * chunks and on every candidate, with their parameters from $5): $1 collection, $2 source, $3 how many nearest chunks each
 * compared chunk contributes, $4 the most chunks of a document that are compared (domain/similar.ts holds
 * the rules this follows; a document of more chunks is sampled by the integer arithmetic samplePositions
 * uses).
 *
 * `found` is a LATERAL join, one HNSW probe per compared chunk of the source against the collection's own
 * partial index (`collection = $1` is what lets the planner use it), outside the source's own chunks; each
 * document it finds gets a small integer, `doc`. `ranked` numbers the chunks of those documents by position
 * without carrying their vectors through the window's sort, and `kept` fetches the vectors of the compared
 * ones only. `pairs` holds every cosine once, as narrow rows (doc, position of the source's chunk, position
 * of the document's chunk, cosine), and everything else is read from it: forward and backward are means of
 * maxima, and the best pair is found by comparing the cosine with each source chunk's maximum, so that no
 * sort of all the pairs is needed; only each document's best pair is joined back to the chunks it names.
 * A cosine pgvector cannot compute (a zero vector gives NaN) counts as 0, as it does in memory. The last
 * SELECT always returns a row, so the source's own size comes back even when no document was found.
 *
 * Vectors of 1,024 floats are stored out of line (TOAST), so reading one for every cosine is slow:
 * a plan that carried chunk ids and locations in every pair row, sorted all the pairs and fetched each
 * stored vector per cosine spent 10 million buffer reads on 1.35 million pairs. Instead `kept` and
 * `compared` hold flat copies (`subvector` over the whole vector), `kept` drives the cross join and
 * `compared` is its small inner side (`OFFSET 0` keeps the planner from flattening that back).
 */
export const similarSql = (scoped: { readonly own: string; readonly near: string } = { own: "", near: "" }): string => `
WITH own AS (
  SELECT o.id, o.location, ${flat("o.embedding")} AS embedding, row_number() OVER (ORDER BY o.ordinal, o.id) - 1 AS pos, count(*) OVER () AS n
  FROM rag_chunk o WHERE o.collection = $1 AND o.source = $2${scoped.own}
), compared AS (
  SELECT id, location, embedding, pos FROM own WHERE ${sampled("pos", "n")}
), found AS (
  SELECT source, row_number() OVER (ORDER BY source) AS doc
  FROM (
    SELECT DISTINCT near.source
    FROM compared s
    CROSS JOIN LATERAL (
      SELECT c.source FROM rag_chunk c
      WHERE c.collection = $1 AND c.source <> $2${scoped.near}
      ORDER BY c.embedding <=> s.embedding LIMIT $3::int
    ) AS near
  ) AS d
), ranked AS (
  SELECT f.doc, c.id, row_number() OVER (PARTITION BY f.doc ORDER BY c.ordinal, c.id) - 1 AS pos, count(*) OVER (PARTITION BY f.doc) AS n
  FROM found f JOIN rag_chunk c ON c.collection = $1 AND c.source = f.source
), kept AS MATERIALIZED (
  SELECT r.doc, r.pos, ${flat("c.embedding")} AS embedding
  FROM ranked r JOIN rag_chunk c ON c.collection = $1 AND c.id = r.id
  WHERE ${sampled("r.pos", "r.n")}
), pairs AS MATERIALIZED (
  SELECT k.doc, x.spos, k.pos AS kpos, x.cos
  FROM kept k
  CROSS JOIN LATERAL (SELECT s.pos AS spos, coalesce(1 - nullif(s.embedding <=> k.embedding, 'NaN'::float8), 0) AS cos FROM compared s OFFSET 0) AS x
), perchunk AS (
  SELECT doc, spos, max(cos) AS top FROM pairs GROUP BY doc, spos
), forward AS (
  SELECT doc, avg(top) AS value FROM perchunk GROUP BY doc
), backward AS (
  SELECT doc, avg(top) AS value FROM (SELECT doc, kpos, max(cos) AS top FROM pairs GROUP BY doc, kpos) AS x GROUP BY doc
), best_chunk AS (
  SELECT DISTINCT ON (doc) doc, spos, top FROM perchunk ORDER BY doc, top DESC, spos
), best AS (
  SELECT b.doc, b.spos, min(p.kpos) AS kpos, b.top AS cos
  FROM best_chunk b JOIN pairs p ON p.doc = b.doc AND p.spos = b.spos AND p.cos = b.top
  GROUP BY b.doc, b.spos, b.top
), documents AS (
  SELECT doc, max(n) AS chunks FROM ranked GROUP BY doc
)
SELECT (SELECT coalesce(max(n), 0) FROM own) AS chunks, (SELECT count(*) FROM compared) AS compared,
       f.source, d.chunks AS document_chunks, fw.value AS forward, bw.value AS backward, t.cos,
       bs.id AS sid, bs.location AS sloc, ck.id AS cid, ck.location AS cloc
FROM (SELECT 1) AS one
LEFT JOIN found f ON true
LEFT JOIN documents d ON d.doc = f.doc
LEFT JOIN forward fw ON fw.doc = f.doc
LEFT JOIN backward bw ON bw.doc = f.doc
LEFT JOIN best t ON t.doc = f.doc
LEFT JOIN compared bs ON bs.pos = t.spos
LEFT JOIN ranked rk ON rk.doc = t.doc AND rk.pos = t.kpos
LEFT JOIN rag_chunk ck ON ck.collection = $1 AND ck.id = rk.id`;

/** `similar` for a scope that sees everything: the statement the plan test reads. */
export const SIMILAR_SQL = similarSql();

type SimilarSql = {
  chunks: string;
  compared: string;
  source: string | null;
  document_chunks: string | null;
  forward: number | null;
  backward: number | null;
  cos: number | null;
  sid: string | null;
  sloc: string | null;
  cid: string | null;
  cloc: string | null;
};

const chunkRef = (id: string | null, location: string | null): ChunkRef => ({ id: id ?? "", location: location ?? "" });

export const makeStore = (pool: () => Promise<Pool>, tuning: { readonly similarTimeoutMs?: number } = {}): Store => {
  const similarTimeoutMs = tuning.similarTimeoutMs ?? SIMILAR_TIMEOUT_MS;
  let ensured: number | undefined;
  let upgraded = false;
  const tablesExist = async (db: Pool): Promise<boolean> => (await query<{ t: string | null }>(db, "SELECT to_regclass('rag_collection')::text AS t")).rows[0]?.t != null;
  /** Whether the tables exist, bringing their columns up to this version first (once per process). */
  const ready = async (db: Pool): Promise<boolean> => {
    if (!(await tablesExist(db))) return false;
    if (upgraded) return true;
    await inTransaction(db, async (client) => {
      await query(client, "SELECT pg_advisory_xact_lock(hashtext('rag_schema'))");
      for (const statement of UPGRADES) await query(client, statement);
      await tighten(client);
    });
    upgraded = true;
    return true;
  };

  /** The feed cursors' table: made on first use, whatever the vector dimension, so a follower can keep its place before any collection exists. */
  let followReady = false;
  const followTable = async (db: Pool): Promise<void> => {
    if (followReady) return;
    await inTransaction(db, async (client) => {
      await query(client, "SELECT pg_advisory_xact_lock(hashtext('rag_schema'))");
      await query(client, FOLLOW_TABLE);
    });
    followReady = true;
  };

  return {
    snapshotCollections: async (scope, copies) => {
      requireAdmin(scope, "snapshot_collections");
      const db = await pool();
      await ready(db);
      await inTransaction(db, async (client) => {
        await query(client, "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        for (const copy of copies) {
          const row = await query(client, `INSERT INTO rag_collection (name, description, source_kind, model, dimension, provider, provider_model, provider_probe, snapshot)
            SELECT $2, description, source_kind, model, dimension, provider, provider_model, provider_probe, true FROM rag_collection WHERE name = $1`, [copy.from, copy.name]);
          if (row.rowCount !== 1) return fail({ kind: "not_found", message: "snapshot source collection does not exist" });
          await query(client, `INSERT INTO rag_document (collection, source, sha256, size, kind, pages, extraction, indexed, source_kind, ref, source_version, meta, valid_from, valid_to, verified, origin)
            SELECT $2, source, sha256, size, kind, pages, extraction, indexed, source_kind, ref, source_version, meta, valid_from, valid_to, verified, origin FROM rag_document WHERE collection = $1`, [copy.from, copy.name]);
          await query(client, `INSERT INTO rag_chunk (collection, source, id, ordinal, location, body, embedding, fts)
            SELECT $2, source, id, ordinal, location, body, embedding, fts FROM rag_chunk WHERE collection = $1`, [copy.from, copy.name]);
          await query(client, indexSql(copy.name, false));
        }
      });
    },
    status: async () => {
      const db = await pool();
      const ext = await query<{ extname: string; extversion: string }>(db, "SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'unaccent')");
      const version = (name: string) => ext.rows.find((r) => r.extname === name)?.extversion;
      if (!(await tablesExist(db))) return { vector: version("vector"), unaccent: version("unaccent"), dimension: undefined, collections: 0, unindexed: [] };
      const meta = await query<{ value: string }>(db, "SELECT value FROM rag_meta WHERE key = 'dimension'");
      const names = await query<{ name: string; indexed: boolean }>(
        db,
        `SELECT c.name, EXISTS (SELECT 1 FROM pg_class x JOIN pg_index i ON i.indexrelid = x.oid
                               WHERE x.relname = 'rag_hnsw_' || left(md5(c.name), 16) AND i.indisvalid) AS indexed
         FROM rag_collection c ORDER BY c.name`,
      );
      return {
        vector: version("vector"),
        unaccent: version("unaccent"),
        dimension: meta.rows[0] ? Number(meta.rows[0].value) : undefined,
        collections: names.rows.length,
        unindexed: names.rows.filter((r) => !r.indexed).map((r) => r.name),
      };
    },

    ensureSchema: async (dimension) => {
      if (ensured === dimension) return;
      const db = await pool();
      if (!Number.isInteger(dimension) || dimension < 1 || dimension > 2000) return fail({ kind: "input", message: `an HNSW index takes 1 to 2000 dimensions, not ${dimension}` });
      await inTransaction(db, async (client) => {
        // One process at a time creates the tables; a second waits and then finds them.
        await query(client, "SELECT pg_advisory_xact_lock(hashtext('rag_schema'))");
        for (const statement of schemaSql(dimension)) await query(client, statement);
        await tighten(client);
      });
      upgraded = true;
      const stored = await query<{ value: string }>(db, "SELECT value FROM rag_meta WHERE key = 'dimension'");
      const existing = Number(stored.rows[0]?.value);
      if (existing !== dimension)
        return fail({ kind: "mismatch", message: `the tables were made for ${existing}-dimension vectors and the embed endpoint makes ${dimension}; an index for another model needs its own database` });
      ensured = dimension;
    },

    collections: async (scope) => {
      const db = await pool();
      if (!(await ready(db))) return [];
      const values: unknown[] = [];
      const documents = access(scope, "d", values);
      const chunks = access(scope, "k", values);
      const named = collectionAccess(scope, "c.name", values);
      const rows = await query<CollectionSql & { documents: string; chunks: string }>(
        db,
        `SELECT ${COLLECTION_COLUMNS},
           (SELECT count(*) FROM rag_document d WHERE d.collection = c.name${documents}) AS documents,
           (SELECT count(*) FROM rag_chunk k WHERE k.collection = c.name${chunks}) AS chunks
         FROM rag_collection c WHERE true${named} ORDER BY c.name`,
        values,
      );
      return rows.rows.map((r): CollectionRow => ({ ...collectionOf(r), documents: Number(r.documents), chunks: Number(r.chunks) }));
    },

    collectionInfos: async (scope) => {
      const db = await pool();
      if (!(await ready(db))) return [];
      const values: unknown[] = [];
      const named = collectionAccess(scope, "c.name", values);
      const rows = await query<CollectionSql>(db, `SELECT ${COLLECTION_COLUMNS} FROM rag_collection c WHERE true${named} ORDER BY c.name`, values);
      return rows.rows.map(collectionOf);
    },

    createCollection: async (scope, row) => {
      requireAdmin(scope, "create_collection");
      return inTransaction(await pool(), async (client) => {
        const out = await query(
          client,
          `INSERT INTO rag_collection (name, description, model, dimension, provider, provider_model, provider_probe, source_kind)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) ON CONFLICT (name) DO NOTHING`,
          [row.name, row.description, row.model, row.dimension, row.provider, row.provider_model, row.provider_probe === undefined ? null : JSON.stringify(row.provider_probe), row.source_kind],
        );
        // Empty, so made at once; a leftover of a dropped namesake would hold none of its rows either.
        if ((out.rowCount ?? 0) > 0) await query(client, indexSql(row.name, false));
        return (out.rowCount ?? 0) > 0;
      });
    },

    ensureIndex: async (scope, name) => {
      requireAdmin(scope, "create_collection");
      const db = await pool();
      const state = await query<{ valid: boolean }>(db, INDEX_STATE, [indexOf(name)]);
      let built = false;
      if (state.rows[0]?.valid !== true) {
        // Concurrently: searches and indexing go on meanwhile. A failed build leaves an invalid index, which is dropped first.
        if (state.rows[0] !== undefined) await query(db, `DROP INDEX CONCURRENTLY IF EXISTS ${indexOf(name)}`);
        await query(db, indexSql(name, true));
        built = true;
      }
      const left = await query<{ n: string }>(
        db,
        `SELECT count(*) AS n FROM rag_collection c WHERE NOT EXISTS (SELECT 1 FROM pg_class x JOIN pg_index i ON i.indexrelid = x.oid
           WHERE x.relname = 'rag_hnsw_' || left(md5(c.name), 16) AND i.indisvalid)`,
      );
      if (Number(left.rows[0]?.n ?? 0) === 0) await query(db, `DROP INDEX CONCURRENTLY IF EXISTS ${SHARED_INDEX}`);
      return built;
    },

    setProvider: async (scope, name, setting) => {
      requireAdmin(scope, "create_collection");
      const out = await query(await pool(), "UPDATE rag_collection SET provider = $2, provider_model = $3, provider_probe = $4::jsonb WHERE name = $1", [
        name,
        setting.provider,
        setting.provider_model,
        setting.provider_probe === undefined ? null : JSON.stringify(setting.provider_probe),
      ]);
      return (out.rowCount ?? 0) > 0;
    },

    addSpent: async (scope, name, usage) => {
      requireWrite(scope, name);
      if (usage.tokens === 0 && usage.neurons === 0) return;
      await query(await pool(), "UPDATE rag_collection SET spent_tokens = spent_tokens + $2, spent_neurons = spent_neurons + $3 WHERE name = $1", [name, usage.tokens, usage.neurons]);
    },

    dropCollection: async (scope, name) => {
      requireAdmin(scope, "drop_collection");
      return inTransaction(await pool(), async (client) => {
        const counts = await query<{ documents: string; chunks: string }>(
          client,
          `SELECT (SELECT count(*) FROM rag_document WHERE collection = $1) AS documents,
                  (SELECT count(*) FROM rag_chunk WHERE collection = $1) AS chunks`,
          [name],
        );
        const gone = await query(client, "DELETE FROM rag_collection WHERE name = $1", [name]);
        if ((gone.rowCount ?? 0) === 0) return undefined;
        await query(client, `DROP INDEX IF EXISTS ${indexOf(name)}`);
        return { documents: Number(counts.rows[0]?.documents ?? 0), chunks: Number(counts.rows[0]?.chunks ?? 0) };
      });
    },

    document: async (scope, collection, source) => {
      const values: unknown[] = [collection, source];
      const seen = access(scope, "d", values);
      const r = await query<DocumentSql>(await pool(), `SELECT ${DOCUMENT_COLUMNS} FROM rag_document d WHERE d.collection = $1 AND d.source = $2${seen}`, values);
      return r.rows[0] === undefined ? undefined : documentOf(r.rows[0]);
    },

    chunkIds: async (scope, collection, source) => {
      const values: unknown[] = [collection, source];
      const seen = access(scope, "c", values);
      const r = await query<{ id: string }>(await pool(), `SELECT c.id FROM rag_chunk c WHERE c.collection = $1 AND c.source = $2${seen}`, values);
      return new Set(r.rows.map((x) => x.id));
    },

    saveDocument: async (scope, collection, document, chunks) => {
      requireWrite(scope, collection);
      requirePartition(scope, document);
      return inTransaction(await pool(), async (client): Promise<SaveResult> => {
        await query(client, "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [collection, document.source]);
        // The chunks to keep were read before this lock; another call may have removed them since.
        const keep = chunks.filter((c) => c.embedding === undefined).map((c) => c.id);
        const present = await query<{ id: string }>(client, "SELECT id FROM rag_chunk WHERE collection = $1 AND source = $2 AND id = ANY($3::text[])", [
          collection,
          document.source,
          keep,
        ]);
        if (present.rows.length < new Set(keep).size) {
          const there = new Set(present.rows.map((r) => r.id));
          return { saved: false, missing: keep.filter((id) => !there.has(id)) };
        }
        await refuseOverlap(client, collection, document.source, document);
        await query(
          client,
          `INSERT INTO rag_document (collection, source, sha256, size, kind, pages, extraction, indexed, source_kind, ref, source_version, meta, valid_from, valid_to, verified, origin)
           VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9, $10, $11::jsonb, $12::date, $13::date, now(), $14)
           ON CONFLICT (collection, source) DO UPDATE SET sha256 = $3, size = $4, kind = $5, pages = $6, extraction = $7, indexed = now(),
             source_kind = $8, ref = $9, source_version = $10, meta = $11::jsonb, valid_from = $12::date, valid_to = $13::date, verified = now(), origin = $14`,
          [
            collection,
            document.source,
            document.sha256,
            document.size,
            document.kind,
            document.pages ?? null,
            document.extraction,
            document.source_kind,
            document.ref,
            document.version,
            JSON.stringify(document.meta),
            document.valid_from ?? null,
            document.valid_to ?? null,
            document.origin ?? null,
          ],
        );
        const ids = chunks.map((c) => c.id);
        const removed = await query(client, "DELETE FROM rag_chunk WHERE collection = $1 AND source = $2 AND NOT (id = ANY($3::text[]))", [collection, document.source, ids]);
        await query(
          client,
          `UPDATE rag_chunk c SET ordinal = u.ordinal FROM unnest($2::text[], $3::int[]) AS u(id, ordinal)
           WHERE c.collection = $1 AND c.id = u.id AND c.ordinal <> u.ordinal`,
          [collection, ids, chunks.map((c) => c.ordinal)],
        );
        const fresh = chunks.filter((c): c is ChunkToStore & { embedding: readonly number[] } => c.embedding !== undefined);
        let added = 0;
        for (let i = 0; i < fresh.length; i += INSERT_BATCH) {
          const batch = fresh.slice(i, i + INSERT_BATCH);
          const inserted = await query<{ inserted: boolean }>(
            client,
            `INSERT INTO rag_chunk (collection, source, id, ordinal, location, body, embedding, fts)
             SELECT $1, $2, u.id, u.ordinal, u.location, u.body, u.embedding::vector, to_tsvector('simple', unaccent(u.body))
             FROM unnest($3::text[], $4::int[], $5::text[], $6::text[], $7::text[]) AS u(id, ordinal, location, body, embedding)
             ON CONFLICT (collection, id) DO UPDATE SET embedding = EXCLUDED.embedding
             RETURNING (xmax = 0) AS inserted`,
            [collection, document.source, batch.map((c) => c.id), batch.map((c) => c.ordinal), batch.map((c) => c.location), batch.map((c) => c.body), batch.map((c) => vectorText(c.embedding))],
          );
          added += inserted.rows.filter((r) => r.inserted).length;
        }
        return { saved: true, added, kept: keep.length, removed: removed.rowCount ?? 0 };
      });
    },

    describeDocument: async (scope, collection, source, d) => {
      requireWrite(scope, collection);
      requirePartition(scope, d);
      return inTransaction(await pool(), async (client) => {
        await query(client, "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [collection, source]);
        await refuseOverlap(client, collection, source, d);
        const values: unknown[] = [collection, source, d.source_kind, d.ref, d.version, JSON.stringify(d.meta), d.valid_from ?? null, d.valid_to ?? null, d.origin ?? null];
        const seen = access(scope, "d", values, "write");
        const r = await query(
          client,
          `UPDATE rag_document d SET source_kind = $3, ref = $4, source_version = $5, meta = $6::jsonb, valid_from = $7::date, valid_to = $8::date,
             origin = coalesce($9, origin), verified = now() WHERE d.collection = $1 AND d.source = $2${seen}`,
          values,
        );
        return (r.rowCount ?? 0) > 0;
      });
    },

    verifyDocuments: async (scope, collection, sources) => {
      requireWrite(scope, collection);
      if (sources.length === 0) return;
      const values: unknown[] = [collection, [...sources]];
      const seen = access(scope, "d", values, "write");
      await query(await pool(), `UPDATE rag_document d SET verified = now() WHERE d.collection = $1 AND d.source = ANY($2::text[])${seen}`, values);
    },

    adoptUnversioned: async (scope, collection, ref, key) => {
      requireWrite(scope, collection);
      const db = await pool();
      // Most writes find nothing to adopt: asked first, outside a transaction, so they cost one indexed read.
      const values: unknown[] = [collection, ref];
      const seen = access(scope, "d", values, "write");
      const there = await query(db, `SELECT 1 FROM rag_document d WHERE d.collection = $1 AND d.source = $2 AND d.ref = $2 AND d.source_version IS NULL${seen}`, values);
      if (there.rows.length === 0) return false;
      return inTransaction(db, async (client) => {
        await query(client, "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [collection, key]);
        await query(client, "SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [collection, ref]);
        const row = await query<{ source_kind: string }>(
          client,
          `SELECT d.source_kind FROM rag_document d WHERE d.collection = $1 AND d.source = $2 AND d.ref = $2 AND d.source_version IS NULL
             AND NOT EXISTS (SELECT 1 FROM rag_document k WHERE k.collection = $1 AND k.source = $3)`,
          [collection, ref, key],
        );
        const found = row.rows[0];
        if (found === undefined) return false;
        await renameDocuments(client, collection, [{ from: ref, to: key, sourceKind: found.source_kind, ref }]);
        return true;
      });
    },

    migrateCollection: async (scope, name, sourceKind, rekey): Promise<MigrationOutcome> => {
      requireAdmin(scope, "a source migration");
      const db = await pool();
      if (!(await ready(db))) return { status: "missing" };
      const outcome = await inTransaction(db, async (client): Promise<MigrationOutcome> => {
        await query(client, "SELECT pg_advisory_xact_lock(hashtext('rag_migrate'), hashtext($1))", [name]);
        const row = await query<{ source_kind: string | null }>(client, "SELECT source_kind FROM rag_collection WHERE name = $1 FOR UPDATE", [name]);
        const current = row.rows[0];
        if (current === undefined) return { status: "missing" };
        if (current.source_kind !== null) return { status: "already", source_kind: current.source_kind };
        const sources = (await query<{ source: string }>(client, "SELECT source FROM rag_document WHERE collection = $1 ORDER BY source", [name])).rows.map((r) => r.source);
        const renames: Rename[] = [];
        const unmapped: { source: string; error: string }[] = [];
        for (const source of sources) {
          const mapped = rekey(source);
          if (mapped.ok) renames.push({ from: source, to: mapped.value.key, sourceKind, ref: mapped.value.ref, origin: mapped.value.origin });
          else unmapped.push({ source, error: mapped.error });
        }
        const first = unmapped[0];
        if (first !== undefined)
          return { status: "refused", unmapped: unmapped.length, error: `${unmapped.length} of the ${sources.length} sources cannot be given a ${sourceKind} reference; the first, ${JSON.stringify(first.source)}: ${first.error}` };
        const byKey = new Map<string, string>();
        const old = new Set(sources);
        for (const r of renames) {
          const before = byKey.get(r.to);
          if (before !== undefined) return { status: "refused", error: `${JSON.stringify(before)} and ${JSON.stringify(r.from)} would both become ${r.to}` };
          byKey.set(r.to, r.from);
          if (r.to !== r.from && old.has(r.to)) return { status: "refused", error: `${JSON.stringify(r.from)} would become ${r.to}, which another document of the collection is already stored under` };
        }
        await query(client, "UPDATE rag_collection SET source_kind = $2 WHERE name = $1", [name, sourceKind]);
        const chunks = await renameDocuments(client, name, renames);
        return { status: "migrated", documents: renames.length, chunks };
      });
      if (outcome.status === "migrated") await inTransaction(db, async (client) => {
        await query(client, "SELECT pg_advisory_xact_lock(hashtext('rag_schema'))");
        await tighten(client);
      });
      return outcome;
    },

    verification: async (scope) => {
      const db = await pool();
      if (!(await ready(db))) return [];
      const values: unknown[] = [];
      const a = access(scope, "d", values);
      const named = collectionAccess(scope, "c.name", values);
      // Past versions of a kind with intervals are history: nothing confirms them again, and they are not counted.
      const r = await query<{ name: string; snapshot: boolean; source_kind: string | null; documents: string; never_verified: string; oldest_verified: Date | null }>(
        db,
        `SELECT c.name, c.snapshot, c.source_kind,
           (SELECT count(*) FROM rag_document d WHERE d.collection = c.name${a}) AS documents,
           (SELECT count(*) FROM rag_document d WHERE d.collection = c.name AND d.verified IS NULL AND (d.valid_to IS NULL OR d.valid_to > current_date)${a}) AS never_verified,
           (SELECT min(d.verified) FROM rag_document d WHERE d.collection = c.name AND (d.valid_to IS NULL OR d.valid_to > current_date)${a}) AS oldest_verified
         FROM rag_collection c WHERE true${named} ORDER BY c.name`,
        values,
      );
      return r.rows.map(
        (x): Verification => ({
          name: x.name,
          ...(x.snapshot ? { snapshot: true as const } : {}),
          source_kind: x.source_kind,
          documents: Number(x.documents),
          never_verified: Number(x.never_verified),
          ...(x.oldest_verified === null ? {} : { oldest_verified: x.oldest_verified.toISOString() }),
        }),
      );
    },

    removeSources: async (scope, collection, path) => {
      requireWrite(scope, collection);
      // What index_path read from that path; a document stored before kinds is its own path.
      const values: unknown[] = [collection, path];
      const seen = access(scope, "d", values, "write");
      const r = await query(
        await pool(),
        `DELETE FROM rag_document d WHERE d.collection = $1 AND (coalesce(d.origin, d.source) = $2 OR left(coalesce(d.origin, d.source), length($2) + 1) = $2 || '/')${seen}`,
        values,
      );
      return r.rowCount ?? 0;
    },

    removeDocuments: async (scope, collection, sources) => {
      requireWrite(scope, collection);
      const values: unknown[] = [collection, [...sources]];
      const seen = access(scope, "d", values, "write");
      const r = await query(await pool(), `DELETE FROM rag_document d WHERE d.collection = $1 AND d.source = ANY($2::text[])${seen}`, values);
      return r.rowCount ?? 0;
    },

    prune: async (scope, collection, folder, { present, recursive }) => {
      requireWrite(scope, collection);
      // The part of the path below the folder, from its leading slash: '/.' in it means a dot-named part.
      const values: unknown[] = [collection, folder, [...present], recursive];
      const seen = access(scope, "d", values, "write");
      const r = await query(
        await pool(),
        `DELETE FROM rag_document d WHERE d.collection = $1 AND left(coalesce(d.origin, d.source), length($2) + 1) = $2 || '/'
           AND NOT (coalesce(d.origin, d.source) = ANY($3::text[]))
           AND position('/.' in substr(coalesce(d.origin, d.source), length($2) + 1)) = 0
           AND ($4 OR position('/' in substr(coalesce(d.origin, d.source), length($2) + 2)) = 0)${seen}`,
        values,
      );
      return r.rowCount ?? 0;
    },

    documents: async (scope, collection, { prefixes, filter, limit, offset }) => {
      const db = await pool();
      const prefix = prefixSql("d.source", prefixes, 2);
      const filtered = filter === undefined ? undefined : filterSql(filter, 2 + (prefix?.values.length ?? 0));
      const values: unknown[] = [collection, ...(prefix?.values ?? []), ...(filtered?.values ?? [])];
      const seen = access(scope, "d", values);
      const where = ["d.collection = $1", ...(prefix === undefined ? [] : [prefix.text]), ...(filtered === undefined ? [] : [filtered.text])].join(" AND ") + seen;
      const total = await query<{ n: string }>(db, `SELECT count(*) AS n FROM rag_document d WHERE ${where}`, values);
      const page = values.length;
      const rows = await query<DocumentSql>(db, `SELECT ${DOCUMENT_COLUMNS} FROM rag_document d WHERE ${where} ORDER BY d.source LIMIT $${page + 1} OFFSET $${page + 2}`, [...values, limit, offset]);
      return { total: Number(total.rows[0]?.n ?? 0), rows: rows.rows.map(documentOf) };
    },

    documentInfos: async (scope, collection, sources) => {
      if (sources.length === 0) return new Map();
      const values: unknown[] = [collection, [...sources]];
      const seen = access(scope, "d", values);
      const r = await query<InfoSql & { source: string }>(await pool(), `SELECT d.source, ${INFO_COLUMNS} FROM rag_document d WHERE d.collection = $1 AND d.source = ANY($2::text[])${seen}`, values);
      return new Map(r.rows.map((x) => [x.source, infoOf(x)]));
    },

    exportDocuments: async (scope, collection, { prefixes, after, limit }) => {
      const db = await pool();
      const prefix = prefixSql("d.source", prefixes, 4);
      const values: unknown[] = [collection, after ?? null, limit, ...(prefix?.values ?? [])];
      const seen = access(scope, "d", values);
      const docs = await query<DocumentSql>(
        db,
        `SELECT ${DOCUMENT_COLUMNS} FROM rag_document d WHERE d.collection = $1 AND ($2::text IS NULL OR d.source > $2::text)${prefix === undefined ? "" : ` AND ${prefix.text}`}${seen}
         ORDER BY d.source LIMIT $3`,
        values,
      );
      if (docs.rows.length === 0) return [];
      const sources = docs.rows.map((r) => r.source);
      // The vectors as their text, read back into numbers exactly: pgvector prints each float4 so that it parses to the same value.
      const chunks = await query<{ source: string; ordinal: number; location: string; body: string; embedding: string }>(
        db,
        "SELECT source, ordinal, location, body, embedding::text AS embedding FROM rag_chunk WHERE collection = $1 AND source = ANY($2::text[]) ORDER BY source, ordinal, id",
        [collection, sources],
      );
      const bySource = new Map<string, ExportedDocument["chunkRows"][number][]>();
      for (const c of chunks.rows) {
        const list = bySource.get(c.source) ?? [];
        list.push({ ordinal: c.ordinal, location: c.location, body: c.body, embedding: JSON.parse(c.embedding) as number[] });
        bySource.set(c.source, list);
      }
      return docs.rows.map((r): ExportedDocument => ({ ...documentOf(r), chunkRows: bySource.get(r.source) ?? [] }));
    },

    followCursor: async (feed, layer) => {
      const db = await pool();
      await followTable(db);
      const r = await query<{ cursor: string }>(db, "SELECT cursor FROM rag_follow_cursor WHERE feed = $1 AND layer = $2", [feed, layer]);
      return r.rows[0] === undefined ? undefined : Number(r.rows[0].cursor);
    },

    saveFollowCursor: async (feed, layer, cursor) => {
      const db = await pool();
      await followTable(db);
      await query(
        db,
        `INSERT INTO rag_follow_cursor (feed, layer, cursor) VALUES ($1, $2, $3)
         ON CONFLICT (feed, layer) DO UPDATE SET cursor = GREATEST(rag_follow_cursor.cursor, EXCLUDED.cursor), updated = now()`,
        [feed, layer, cursor],
      );
    },

    clearFollowCursor: async (feed, layer) => {
      const db = await pool();
      await followTable(db);
      await query(db, "DELETE FROM rag_follow_cursor WHERE feed = $1 AND layer = $2", [feed, layer]);
    },

    nearest: async (scope, search, embedding, limit) =>
      inTransaction(await pool(), async (client) => {
        await tuneHnsw(client);
        // One collection per query, so the planner proves its partial index applies; their cosines compare, as one model embedded them all.
        // The scope is a filter on the index scan: the iterative scan keeps reading the graph until `limit` rows pass it.
        const hits: Hit[] = [];
        for (const collection of search.collections) {
          const more = scopeSql(search, 4);
          const values: unknown[] = [vectorText(embedding), collection, limit, ...more.values];
          const seen = access(scope, "c", values);
          const r = await query<{ collection: string; id: string; value: number }>(
            client,
            `SELECT c.collection, c.id, 1 - (c.embedding <=> $1::vector) AS value FROM rag_chunk c
             WHERE c.collection = $2${more.text}${seen}
             ORDER BY c.embedding <=> $1::vector LIMIT $3`,
            values,
          );
          hits.push(...r.rows.map((x): Hit => ({ collection: x.collection, id: x.id, value: Number(x.value) })));
        }
        // relaxed_order may return neighbours slightly out of order: sort them again.
        return hits.sort((a, b) => b.value - a.value).slice(0, limit);
      }),

    similar: async (scope, search) => {
      try {
        return await inTransaction(await pool(), async (client) => {
          await tuneHnsw(client);
          await query(client, `SET LOCAL statement_timeout = ${Math.trunc(similarTimeoutMs)}`);
          const values: unknown[] = [search.collection, search.source, search.candidates, search.sample];
          const own = access(scope, "o", values);
          const near = access(scope, "c", values);
          const r = await query<SimilarSql>(client, similarSql({ own, near }), values);
          return {
            chunks: Number(r.rows[0]?.chunks ?? 0),
            compared: Number(r.rows[0]?.compared ?? 0),
            documents: r.rows.flatMap((x) =>
              x.source === null
                ? []
                : [
                    {
                      source: x.source,
                      chunks: Number(x.document_chunks),
                      forward: Number(x.forward),
                      backward: Number(x.backward),
                      best: { value: Number(x.cos), chunk: chunkRef(x.cid, x.cloc), sourceChunk: chunkRef(x.sid, x.sloc) },
                    },
                  ],
            ),
          };
        });
      } catch (thrown) {
        const e = asAppError(thrown);
        if (e?.kind !== "database" || e.code !== "57014") throw thrown;
        return fail({
          kind: "database",
          code: "57014",
          message: `finding similar documents ran past its ${similarTimeoutMs / 1000} s limit and was cancelled; call again with a smaller candidates (health lists any collection without a vector index of its own, which makes it far slower)`,
        });
      }
    },

    matching: async (scope, search: SearchScope, text, limit) =>
      inTransaction(await pool(), async (client) => {
        // The full-text half is bounded: a question whose every word is frequent still matches most of a
        // large collection, and ranking every match can take tens of seconds. Past the bound the
        // query is cancelled (SQLSTATE 57014) and search goes on with the vector half.
        await query(client, `SET LOCAL statement_timeout = ${MATCH_TIMEOUT_MS}`);
        // ANY word of the query (OR), accents removed on both sides, words of one or two letters and the
        // stop words of Postgres's english and romanian configurations left out ("the", "when": they match
        // nearly every passage and rank nothing):
        // a question rarely shares all its words with the passage that answers it.
        const more = scopeSql(search, 4);
        const values: unknown[] = [text, search.collections, limit, ...more.values];
        const seen = access(scope, "c", values);
        const r = await query<{ collection: string; id: string; value: number }>(
          client,
          `WITH q AS (
             SELECT to_tsquery('simple', string_agg(quote_literal(t.lexeme), ' | ')) AS tsq
             FROM unnest(to_tsvector('simple', unaccent($1))) AS t
             WHERE length(t.lexeme) > 2
               AND to_tsvector('english', t.lexeme) <> ''::tsvector
               AND to_tsvector('romanian', t.lexeme) <> ''::tsvector)
           SELECT c.collection, c.id, ts_rank(c.fts, q.tsq) AS value
           FROM rag_chunk c, q
           WHERE q.tsq IS NOT NULL AND c.fts @@ q.tsq AND c.collection = ANY($2::text[])${more.text}${seen}
           ORDER BY value DESC, c.id LIMIT $3`,
          values,
        );
        return r.rows.map((x) => ({ collection: x.collection, id: x.id, value: Number(x.value) }));
      }),

    chunks: async (scope, keys) => {
      if (keys.length === 0) return [];
      const values: unknown[] = [keys.map((k) => k.collection), keys.map((k) => k.id)];
      const seen = access(scope, "c", values);
      const r = await query<ChunkSql & InfoSql>(
        await pool(),
        `SELECT c.collection, c.source, c.id, c.ordinal, c.location, c.body, ${INFO_COLUMNS}
         FROM rag_chunk c JOIN unnest($1::text[], $2::text[]) AS k(collection, id) ON c.collection = k.collection AND c.id = k.id
         JOIN rag_document d ON d.collection = c.collection AND d.source = c.source
         WHERE true${seen}`,
        values,
      );
      return r.rows.map(
        (x): ChunkWithDocument => ({ collection: x.collection, source: x.source, id: x.id, ordinal: x.ordinal, location: x.location, body: x.body, document: infoOf(x) }),
      );
    },

    range: async (scope, collection, source, from, to): Promise<readonly StoredChunk[]> => {
      const values: unknown[] = [collection, source, from, to];
      const seen = access(scope, "c", values);
      const r = await query<ChunkSql>(
        await pool(),
        `SELECT c.collection, c.source, c.id, c.ordinal, c.location, c.body FROM rag_chunk c
         WHERE c.collection = $1 AND c.source = $2 AND c.ordinal BETWEEN $3 AND $4${seen} ORDER BY c.ordinal`,
        values,
      );
      return r.rows;
    },
  };
};

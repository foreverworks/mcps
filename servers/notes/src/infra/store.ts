import { once } from "@foreverworks/mcp-kit";
import pg from "pg";

import type { Change, EventPage, IndexRow, ListItem, Op, Store, Version, WriteTx } from "../app/ports.js";
import { asAppError, fail } from "../domain/errors.js";
import type { EventKind, NoteEvent } from "../domain/events.js";
import type { Frontmatter } from "../domain/frontmatter.js";
import type { IndexEntry } from "../domain/indexing.js";
import { resolveLink, type Candidate } from "../domain/links.js";
import type { LinkView, NoteRecord } from "../domain/note.js";
import type { Pool } from "./database.js";
import { CHANNEL, makeFeed } from "./feed.js";
import { SCHEMA } from "./schema.js";

type Db = Pool | pg.PoolClient;

const query = <R extends pg.QueryResultRow = pg.QueryResultRow>(db: Db, sql: string, params: readonly unknown[] = []): Promise<pg.QueryResult<R>> => db.query<R>(sql, params as unknown[]);

/** The one lock every write takes first, so `seq` follows the order changes become visible. */
const WRITE_LOCK = "SELECT pg_advisory_xact_lock(hashtextextended('notes_write', 0))";
const SCHEMA_LOCK = "SELECT pg_advisory_xact_lock(hashtextextended('notes_schema', 0))";

export const inTransaction = async <T>(db: Pool, work: (client: pg.PoolClient) => Promise<T>, lock: string): Promise<T> => {
  const client = await db.connect();
  /** Set when the connection can no longer be trusted: it is closed instead of going back to the pool. */
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    await client.query(lock);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (thrown) {
    await client.query("ROLLBACK").catch((cause: unknown) => {
      broken = cause instanceof Error ? cause : new Error(String(cause));
    });
    throw thrown;
  } finally {
    client.release(broken);
  }
};

/** A failure of ours passes; anything else from the driver becomes a `database` failure carrying Postgres's own message. */
const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (thrown) {
    if (asAppError(thrown) !== undefined) throw thrown;
    const code = typeof thrown === "object" && thrown !== null && "code" in thrown && typeof thrown.code === "string" ? thrown.code : undefined;
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    return fail(code === undefined ? { kind: "database", message } : { kind: "database", message, code });
  }
};

type NoteRow = {
  layer: string;
  path: string;
  content: string;
  sha256: string;
  frontmatter: Frontmatter | null;
  name: string | null;
  description: string | null;
  type: string | null;
  body: string;
  version: number;
  seq: string;
  archived: boolean;
  created_at: Date;
  updated_at: Date;
  updated_by: string;
};

const NOTE_COLUMNS = "layer, path, content, sha256, frontmatter, name, description, type, body, version, seq, archived, created_at, updated_at, updated_by";

const recordOf = (row: NoteRow, links: readonly LinkView[]): NoteRecord => ({
  layer: row.layer,
  path: row.path,
  content: row.content,
  sha256: row.sha256,
  version: row.version,
  seq: Number(row.seq),
  archived: row.archived,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
  updatedBy: row.updated_by,
  name: row.name,
  description: row.description,
  type: row.type,
  frontmatter: row.frontmatter,
  body: row.body,
  links,
});

const linksOf = async (db: Db, layer: string, path: string): Promise<LinkView[]> => {
  const rows = await query<{ target: string; to_path: string | null }>(db, "SELECT target, to_path FROM links WHERE layer = $1 AND from_path = $2 ORDER BY position", [layer, path]);
  return rows.rows.map((r) => ({ target: r.target, resolved: r.to_path }));
};

const readNote = async (db: Db, layer: string, path: string, lock: boolean): Promise<NoteRecord | undefined> => {
  const found = await query<NoteRow>(db, `SELECT ${NOTE_COLUMNS} FROM notes WHERE layer = $1 AND path = $2${lock ? " FOR UPDATE" : ""}`, [layer, path]);
  const row = found.rows[0];
  return row === undefined ? undefined : recordOf(row, await linksOf(db, layer, path));
};

const candidatesOf = async (db: Db, layer: string, texts: readonly string[]): Promise<Candidate[]> =>
  (await query<Candidate>(db, "SELECT path, name, stem FROM notes WHERE layer = $1 AND NOT archived AND (name = ANY($2) OR stem = ANY($2))", [layer, texts])).rows;

/** Makes these entries the ones the index note keeps, whatever it kept before (none when the list is empty). */
const replaceIndexEntries = async (db: Db, layer: string, path: string, entries: readonly IndexEntry[]): Promise<void> => {
  await query(db, "DELETE FROM index_entries WHERE layer = $1 AND index_path = $2", [layer, path]);
  if (entries.length === 0) return;
  await query(
    db,
    `INSERT INTO index_entries (layer, index_path, section, position, title, target, href, hook, line)
     SELECT $1::text, $2::text, e.section, e.position, e.title, e.target, e.href, e.hook, e.line
     FROM unnest($3::text[], $4::int[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[]) AS e(section, position, title, target, href, hook, line)`,
    [layer, path, entries.map((e) => e.section), entries.map((e) => e.position), entries.map((e) => e.title), entries.map((e) => e.target), entries.map((e) => e.href), entries.map((e) => e.hook), entries.map((e) => e.line)],
  );
};

const writeTx = (client: pg.PoolClient): WriteTx => ({
  current: (layer, path) => readNote(client, layer, path, true),
  candidates: (layer, texts) => candidatesOf(client, layer, texts),

  save: async (change: Change): Promise<NoteRecord> => {
    const d = change.derived;
    const saved = await query<{ seq: string; created_at: Date }>(
      client,
      `INSERT INTO notes (layer, path, content, sha256, frontmatter, name, description, type, body, stem, version, seq, archived, created_at, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, nextval('notes_seq'), $12, $13, $13, $14)
       ON CONFLICT (layer, path) DO UPDATE SET
         content = EXCLUDED.content, sha256 = EXCLUDED.sha256, frontmatter = EXCLUDED.frontmatter, name = EXCLUDED.name,
         description = EXCLUDED.description, type = EXCLUDED.type, body = EXCLUDED.body, stem = EXCLUDED.stem,
         version = EXCLUDED.version, seq = EXCLUDED.seq, archived = EXCLUDED.archived,
         updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
       RETURNING seq, created_at`,
      [change.layer, change.path, change.content, d.sha256, d.frontmatter === null ? null : JSON.stringify(d.frontmatter), d.name, d.description, d.type, d.body, d.stem, change.version, change.archived, change.at.toISOString(), change.by],
    );
    await query(
      client,
      "INSERT INTO note_versions (layer, path, version, content, sha256, archived, op, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [change.layer, change.path, change.version, change.content, d.sha256, change.archived, change.op, change.at.toISOString(), change.by],
    );
    await query(client, "DELETE FROM links WHERE layer = $1 AND from_path = $2", [change.layer, change.path]);
    if (change.links.length > 0) {
      await query(
        client,
        `INSERT INTO links (layer, from_path, position, target, to_layer, to_path)
         SELECT $1::text, $2::text, t.position, t.target, CASE WHEN t.to_path IS NULL THEN NULL ELSE $1::text END, t.to_path
         FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS t(target, to_path, position)`,
        [change.layer, change.path, change.links.map((l) => l.target), change.links.map((l) => l.path)],
      );
    }
    await replaceIndexEntries(client, change.layer, change.path, change.indexEntries);
    // The feed's line is written with the change, in this transaction, so a rolled-back change leaves none; the
    // notification is sent at commit, and a listener that misses it still finds the line.
    if (change.event !== undefined) {
      const logged = await query<{ seq: string }>(
        client,
        "INSERT INTO note_events (layer, path, from_path, version, kind, actor, at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING seq",
        [change.layer, change.path, change.event.fromPath, change.version, change.event.kind, change.by, change.at.toISOString()],
      );
      await query(client, `SELECT pg_notify('${CHANNEL}', $1)`, [logged.rows[0]?.seq ?? ""]);
    }
    const row = saved.rows[0];
    if (row === undefined) return fail({ kind: "database", message: "the note was not saved" });
    return {
      layer: change.layer,
      path: change.path,
      content: change.content,
      sha256: d.sha256,
      version: change.version,
      seq: Number(row.seq),
      archived: change.archived,
      createdAt: row.created_at.toISOString(),
      updatedAt: change.at.toISOString(),
      updatedBy: change.by,
      name: d.name,
      description: d.description,
      type: d.type,
      frontmatter: d.frontmatter,
      body: d.body,
      links: change.links.map((l) => ({ target: l.target, resolved: l.path })),
    };
  },

  indexEntries: async (layer, path) => {
    const rows = await query<{ section: string; position: number; title: string; target: string; href: string; hook: string | null; line: string }>(
      client,
      "SELECT section, position, title, target, href, hook, line FROM index_entries WHERE layer = $1 AND index_path = $2 ORDER BY position",
      [layer, path],
    );
    return rows.rows;
  },

  setIndexEntries: (layer, path, entries) => replaceIndexEntries(client, layer, path, entries),

  reresolve: async (layer, texts) => {
    const links = await query<{ from_path: string; target: string; to_path: string | null }>(client, "SELECT from_path, target, to_path FROM links WHERE layer = $1 AND target = ANY($2)", [layer, texts]);
    if (links.rows.length === 0) return;
    const candidates = await candidatesOf(client, layer, texts);
    const moved = links.rows
      .map((l) => ({ ...l, now: resolveLink(l.target, candidates) }))
      .filter((l) => l.now !== l.to_path);
    if (moved.length === 0) return;
    await query(
      client,
      `UPDATE links l SET to_layer = CASE WHEN u.to_path IS NULL THEN NULL ELSE l.layer END, to_path = u.to_path
       FROM unnest($2::text[], $3::text[], $4::text[]) AS u(from_path, target, to_path)
       WHERE l.layer = $1 AND l.from_path = u.from_path AND l.target = u.target`,
      [layer, moved.map((l) => l.from_path), moved.map((l) => l.target), moved.map((l) => l.now)],
    );
  },
});

type EventRow = { seq: string; layer: string; path: string; from_path: string | null; version: number; kind: EventKind; actor: string; at: Date };

const eventOf = (r: EventRow): NoteEvent => ({ seq: Number(r.seq), layer: r.layer, path: r.path, fromPath: r.from_path, version: r.version, kind: r.kind, actor: r.actor, at: r.at.toISOString() });

const EVENT_COLUMNS = "seq, layer, path, from_path, version, kind, actor, at";

/** What the store needs beyond the pool, all optional: a feed connection, and how long to keep events. */
export type StoreOptions = {
  /** A connection of its own for LISTEN. Without it `watch` fails and the notifications are never waited for. */
  readonly listen?: () => Promise<pg.Client>;
  readonly log?: (line: string) => void;
  /** How long an event is kept, in milliseconds; events older than that are removed (at most every ten minutes, after a write or a read of the feed). Without it none are. */
  readonly eventRetentionMs?: () => Promise<number>;
  readonly now?: () => Date;
};

const PRUNE_EVERY_MS = 10 * 60_000;

export const makeStore = (pool: () => Promise<Pool>, options: StoreOptions = {}): Store => {
  /** The tables exist: made once per process, by one process at a time. */
  const ready = once(async (): Promise<Pool> => {
    const db = await pool();
    await inTransaction(
      db,
      async (client) => {
        for (const statement of SCHEMA) await client.query(statement);
      },
      SCHEMA_LOCK,
    );
    return db;
  });

  const feed = makeFeed({
    connect: () => (options.listen === undefined ? fail({ kind: "config", message: "no database connection for the change feed is configured" }) : options.listen()),
    after: async (since, limit) => {
      const db = await ready();
      const rows = await query<EventRow>(db, `SELECT ${EVENT_COLUMNS} FROM note_events WHERE seq > $1 ORDER BY seq LIMIT $2`, [since, limit]);
      return rows.rows.map(eventOf);
    },
    head: async () => {
      const db = await ready();
      return Number((await query<{ head: string }>(db, "SELECT coalesce(max(seq), 0) AS head FROM note_events")).rows[0]?.head ?? 0);
    },
    log: options.log ?? ((line) => console.error(line)),
  });

  const prune = async (before: Date): Promise<number> => {
    const db = await ready();
    const removed = await query<{ n: string }>(
      db,
      `WITH gone AS (DELETE FROM note_events WHERE at < $1 RETURNING layer, seq),
            marked AS (
              INSERT INTO note_event_floor (layer, seq) SELECT layer, max(seq) FROM gone GROUP BY layer
              ON CONFLICT (layer) DO UPDATE SET seq = greatest(note_event_floor.seq, EXCLUDED.seq))
       SELECT count(*) AS n FROM gone`,
      [before.toISOString()],
    );
    return Number(removed.rows[0]?.n ?? 0);
  };

  let lastPrune = 0;
  /** Removes events past their retention, at most every ten minutes in this process; a failure is logged, never the caller's. */
  const maybePrune = async (): Promise<void> => {
    if (options.eventRetentionMs === undefined) return;
    const now = (options.now ?? (() => new Date()))();
    if (now.getTime() - lastPrune < PRUNE_EVERY_MS && lastPrune !== 0) return;
    lastPrune = now.getTime();
    try {
      await prune(new Date(now.getTime() - (await options.eventRetentionMs())));
    } catch (error: unknown) {
      lastPrune = 0;
      (options.log ?? ((line) => console.error(line)))(`notes: removing old events failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return {
    get: (layer, path) =>
      guarded(async () => {
        const db = await ready();
        return readNote(db, layer, path, false);
      }),

    list: (q) =>
      guarded(async () => {
        const db = await ready();
        const rows = await query<{
          layer: string;
          path: string;
          name: string | null;
          description: string | null;
          type: string | null;
          version: number;
          sha256: string;
          archived: boolean;
          seq: string;
          bytes: number;
          updated_at: Date;
          updated_by: string;
        }>(
          db,
          `SELECT layer, path, name, description, type, version, sha256, archived, seq, octet_length(content) AS bytes, updated_at, updated_by
           FROM notes
           WHERE layer = ANY($1) AND ($2::text IS NULL OR type = $2) AND ($3::text IS NULL OR starts_with(path, $3))
             AND ($4::bigint IS NULL OR seq > $4) AND ($5 OR NOT archived)
           ORDER BY seq LIMIT $6`,
          [q.layers, q.type ?? null, q.prefix ?? null, q.since ?? null, q.includeArchived, q.limit + 1],
        );
        const items: ListItem[] = rows.rows.slice(0, q.limit).map((r) => ({
          layer: r.layer,
          path: r.path,
          name: r.name,
          description: r.description,
          type: r.type,
          version: r.version,
          sha256: r.sha256,
          archived: r.archived,
          seq: Number(r.seq),
          bytes: r.bytes,
          updatedAt: r.updated_at.toISOString(),
          updatedBy: r.updated_by,
        }));
        return { items, hasMore: rows.rows.length > q.limit };
      }),

    search: (q) =>
      guarded(async () => {
        const db = await ready();
        const rows = await query<{ layer: string; path: string; name: string | null; description: string | null; type: string | null; version: number; score: number; snippet: string }>(
          db,
          `WITH q AS (SELECT websearch_to_tsquery('simple', $1) AS tsq),
                hits AS (
                  SELECT n.layer, n.path, n.name, n.description, n.type, n.version, n.body, ts_rank_cd(n.search, q.tsq)::float8 AS score
                  FROM notes n, q
                  WHERE n.layer = ANY($2) AND NOT n.archived AND n.search @@ q.tsq AND ($3::text IS NULL OR n.type = $3)
                  ORDER BY score DESC, n.layer, n.path LIMIT $4)
           SELECT h.layer, h.path, h.name, h.description, h.type, h.version, h.score,
                  ts_headline('simple', h.body, q.tsq, 'StartSel=[[, StopSel=]], MaxWords=30, MinWords=10, MaxFragments=1') AS snippet
           FROM hits h, q ORDER BY h.score DESC, h.layer, h.path`,
          [q.query, q.layers, q.type ?? null, q.limit],
        );
        return rows.rows.map((r) => ({ ...r }));
      }),

    history: (layer, path, limit, budgetBytes) =>
      guarded(async () => {
        const db = await ready();
        const rows = await query<{ version: number; content: string; sha256: string; archived: boolean; op: Op; updated_at: Date; updated_by: string; page_size: string }>(
          db,
          `WITH page AS (
             SELECT version, octet_length(content) AS size FROM note_versions
             WHERE layer = $1 AND path = $2 ORDER BY version DESC LIMIT $3),
           sized AS (
             SELECT version, coalesce(sum(size) OVER (ORDER BY version DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS before FROM page)
           SELECT v.version, v.content, v.sha256, v.archived, v.op, v.updated_at, v.updated_by, (SELECT count(*) FROM page) AS page_size
           FROM sized s JOIN note_versions v ON v.layer = $1 AND v.path = $2 AND v.version = s.version
           WHERE s.before < $4 ORDER BY v.version DESC`,
          [layer, path, limit + 1, budgetBytes],
        );
        const versions = rows.rows.slice(0, limit).map((r): Version => ({ version: r.version, content: r.content, sha256: r.sha256, archived: r.archived, op: r.op, updatedAt: r.updated_at.toISOString(), updatedBy: r.updated_by }));
        return { versions, hasMore: Number(rows.rows[0]?.page_size ?? 0) > versions.length };
      }),

    exportPage: (layer, since, limit, budgetBytes) =>
      guarded(async () => {
        const db = await ready();
        const rows = await query<{ path: string; content: string; sha256: string; version: number; archived: boolean; seq: string; page_size: string }>(
          db,
          `WITH page AS (
             SELECT path, seq, octet_length(content) AS size FROM notes
             WHERE layer = $1 AND ($2::bigint IS NULL OR seq > $2) ORDER BY seq LIMIT $3),
           sized AS (
             SELECT path, seq, coalesce(sum(size) OVER (ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS before FROM page)
           SELECT n.path, n.content, n.sha256, n.version, n.archived, n.seq, (SELECT count(*) FROM page) AS page_size
           FROM sized s JOIN notes n ON n.layer = $1 AND n.path = s.path
           WHERE s.before < $4 ORDER BY s.seq`,
          [layer, since ?? null, limit + 1, budgetBytes],
        );
        const files = rows.rows.slice(0, limit).map((r) => ({ path: r.path, content: r.content, sha256: r.sha256, version: r.version, archived: r.archived, seq: Number(r.seq) }));
        const pageSize = Number(rows.rows[0]?.page_size ?? 0);
        return { files, hasMore: pageSize > files.length };
      }),

    livePaths: (layer, prefix) =>
      guarded(async () => {
        const db = await ready();
        const rows = await query<{ path: string }>(db, "SELECT path FROM notes WHERE layer = $1 AND NOT archived AND starts_with(path, $2) ORDER BY path", [layer, prefix]);
        return rows.rows.map((r) => r.path);
      }),

    unresolved: (layer, paths) =>
      guarded(async () => {
        const db = await ready();
        const rows = await query<{ from_path: string; targets: string[] }>(
          db,
          "SELECT from_path, array_agg(target ORDER BY position) AS targets FROM links WHERE layer = $1 AND from_path = ANY($2) AND to_path IS NULL GROUP BY from_path",
          [layer, paths],
        );
        return new Map(rows.rows.map((r) => [r.from_path, r.targets] as const));
      }),

    index: (q) =>
      guarded(async () => {
        const db = await ready();
        const rows = await query<{ index_path: string; section: string; position: number; title: string; target: string; href: string; hook: string | null; line: string }>(
          db,
          `SELECT index_path, section, position, title, target, href, hook, line FROM index_entries
           WHERE layer = $1 AND ($2::text IS NULL OR index_path = $2) AND ($3::text IS NULL OR target = $3) AND ($4::text IS NULL OR section = $4)
             AND ($6::text IS NULL OR index_path COLLATE "C" > $6::text COLLATE "C" OR (index_path = $6::text AND position > $7::int))
           ORDER BY index_path COLLATE "C", position LIMIT $5`,
          [q.layer, q.indexPath ?? null, q.target ?? null, q.section ?? null, q.limit + 1, q.after?.indexPath ?? null, q.after?.position ?? 0],
        );
        const entries = rows.rows.slice(0, q.limit).map((r): IndexRow => ({ indexPath: r.index_path, section: r.section, position: r.position, title: r.title, target: r.target, href: r.href, hook: r.hook, line: r.line }));
        return { entries, hasMore: rows.rows.length > q.limit };
      }),

    indexedPaths: (layer) =>
      guarded(async () => {
        const db = await ready();
        const rows = await query<{ index_path: string }>(db, "SELECT DISTINCT index_path FROM index_entries WHERE layer = $1 ORDER BY index_path", [layer]);
        return rows.rows.map((r) => r.index_path);
      }),

    events: (q) =>
      guarded(async (): Promise<EventPage> => {
        const db = await ready();
        await maybePrune();
        if (q.layers.length === 0) return { events: [], hasMore: false, head: 0, pruned: 0 };
        const scope = [q.layers, q.path ?? null, q.prefix ?? null];
        // The newest event in scope is read first, and the floor last: an event committed between the reads is a later one, never one the cursor skips.
        const head = Number((await query<{ head: string }>(db, "SELECT coalesce(max(seq), 0) AS head FROM note_events WHERE layer = ANY($1) AND ($2::text IS NULL OR path = $2 OR from_path = $2) AND ($3::text IS NULL OR starts_with(path, $3) OR starts_with(from_path, $3))", scope)).rows[0]?.head ?? 0);
        const since = q.since === "now" ? head : q.since;
        const rows =
          q.since === "now"
            ? []
            : (
                await query<EventRow>(
                  db,
                  `SELECT ${EVENT_COLUMNS} FROM note_events
                   WHERE layer = ANY($1) AND ($2::text IS NULL OR path = $2 OR from_path = $2) AND ($3::text IS NULL OR starts_with(path, $3) OR starts_with(from_path, $3))
                     AND ($4::bigint IS NULL OR seq > $4) AND ($5::text IS NULL OR actor <> $5)
                   ORDER BY seq LIMIT $6`,
                  [...scope, since ?? null, q.excludeActor ?? null, q.limit + 1],
                )
              ).rows;
        const pruned = Number((await query<{ pruned: string }>(db, "SELECT coalesce(max(seq), 0) AS pruned FROM note_event_floor WHERE layer = ANY($1)", [q.layers])).rows[0]?.pruned ?? 0);
        return { events: rows.slice(0, q.limit).map(eventOf), hasMore: rows.length > q.limit, head, pruned };
      }),

    eventsAfter: (since, limit) =>
      guarded(async () => {
        const db = await ready();
        return (await query<EventRow>(db, `SELECT ${EVENT_COLUMNS} FROM note_events WHERE seq > $1 ORDER BY seq LIMIT $2`, [since, limit])).rows.map(eventOf);
      }),

    eventHead: () =>
      guarded(async () => {
        const db = await ready();
        return Number((await query<{ head: string }>(db, "SELECT coalesce(max(seq), 0) AS head FROM note_events")).rows[0]?.head ?? 0);
      }),

    pruneEvents: (before) => guarded(() => prune(before)),

    watch: (listener) => guarded(() => feed.watch(listener)),

    transaction: (work) =>
      guarded(async () => {
        const db = await ready();
        const result = await inTransaction(db, (client) => work(writeTx(client)), WRITE_LOCK);
        void maybePrune();
        return result;
      }),
  };
};

/**
 * The Store port in memory, for the server tests: the same contract as
 * infra/store.ts (which scripts/integration.ts drives against Postgres), with
 * cosine by brute force and "any word" full-text matching by set overlap.
 */
import type { ChunkToStore, CollectionRow, DocumentInfo, DocumentRow, ExportedDocument, MigrationOutcome, SaveResult, SearchScope, Store, StoredChunk } from "../src/app/ports.js";
import { chunkId } from "../src/domain/chunk.js";
import { fail, inputError } from "../src/domain/errors.js";
import { adminRefusal, canRead, canWrite, PARTITIONED_KINDS, partitionPrefixes, partitionRefusal, type Scope, writeRefusal } from "../src/domain/scope.js";
import { compare, samplePositions, type Compared } from "../src/domain/similar.js";
import { overlaps } from "../src/domain/sources/document.js";
import { passes, type DocumentFilter } from "../src/domain/sources/where.js";

type Doc = Omit<DocumentRow, "chunks">;
type Row = StoredChunk & { readonly embedding: readonly number[] };

const words = (text: string): Set<string> =>
  new Set(
    text
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 2),
  );

const cosine = (a: readonly number[], b: readonly number[]): number => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  a.forEach((x, i) => {
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  });
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
};

export const memoryStore = (options: { readonly now?: () => Date } = {}): Store & { readonly rows: () => readonly Row[] } => {
  const verifiedAt = () => (options.now?.() ?? new Date("2026-01-01T00:00:00Z")).toISOString();
  let dimension: number | undefined;
  const collections = new Map<string, Omit<CollectionRow, "documents" | "chunks">>();
  const documents = new Map<string, Doc & { collection: string }>();
  let chunks: Row[] = [];
  const cursors = new Map<string, number>();
  const docKey = (c: string, s: string) => `${c}\u0000${s}`;
  const prefixed = (source: string, prefixes: readonly string[] | undefined) => prefixes === undefined || prefixes.length === 0 || prefixes.some((p) => source.startsWith(p));
  const filtered = (collection: string, source: string, filter: DocumentFilter | undefined) => {
    if (filter === undefined) return true;
    const d = documents.get(docKey(collection, source));
    return d !== undefined && passes(d, filter);
  };
  /** What a scope lets a call read (or change) of a collection's document by its key, as the SQL's access condition says. */
  const sees = (scope: Scope, collection: string, source: string, grant: "read" | "write" = "read"): boolean => {
    if (!(grant === "read" ? canRead(scope, collection) : canWrite(scope, collection))) return false;
    const prefixes = partitionPrefixes(scope, grant);
    if (prefixes === undefined) return true;
    const kind = collections.get(collection)?.source_kind;
    return !PARTITIONED_KINDS.some((k) => k.name === kind) || prefixes.some((p) => source.startsWith(p));
  };
  const requireWrite = (scope: Scope, collection: string) => {
    const refused = writeRefusal(scope, collection);
    if (refused !== undefined) fail(refused);
  };
  const requireAdmin = (scope: Scope, what: string) => {
    const refused = adminRefusal(scope, what);
    if (refused !== undefined) fail(refused);
  };
  const requirePartition = (scope: Scope, d: { readonly source_kind: string; readonly ref: string }) => {
    const refused = partitionRefusal(scope, d.source_kind, d.ref);
    if (refused !== undefined) fail(refused);
  };
  const inScope = (access: Scope, r: Row, scope: SearchScope) =>
    scope.collections.includes(r.collection) && prefixed(r.source, scope.sourcePrefixes) && filtered(r.collection, r.source, scope.filter) && sees(access, r.collection, r.source);
  const docRow = (d: Doc & { collection: string }): DocumentRow => {
    const { collection: _collection, ...row } = d;
    return { ...row, chunks: chunks.filter((r) => r.collection === d.collection && r.source === d.source).length };
  };
  const visibleDoc = (scope: Scope, collection: string, source: string, grant: "read" | "write" = "read") => {
    const d = documents.get(docKey(collection, source));
    return d !== undefined && sees(scope, collection, source, grant) ? d : undefined;
  };
  const infoOf = (d: Doc): DocumentInfo => ({
    ...(d.source_kind === undefined ? {} : { source_kind: d.source_kind }),
    ...(d.ref === undefined ? {} : { ref: d.ref }),
    ...(d.version === undefined ? {} : { version: d.version }),
    meta: d.meta,
    ...(d.valid_from === undefined ? {} : { valid_from: d.valid_from }),
    ...(d.valid_to === undefined ? {} : { valid_to: d.valid_to }),
  });
  /** What prune and remove_source match: the file a document was read from, or, before kinds, its own key. */
  const pathOf = (d: Doc) => d.origin ?? d.source;
  const under = (source: string, path: string) => source === path || source.startsWith(`${path}/`);
  const refuseOverlap = (collection: string, source: string, d: { ref: string; valid_from?: string | undefined; valid_to?: string | undefined }) => {
    if (d.valid_from === undefined) return;
    const mine = { validFrom: d.valid_from, validTo: d.valid_to };
    const other = [...documents.values()].find(
      (o) => o.collection === collection && o.ref === d.ref && o.source !== source && o.valid_from !== undefined && overlaps({ validFrom: o.valid_from, validTo: o.valid_to }, mine),
    );
    if (other !== undefined) fail(inputError(`${source} overlaps ${other.source}: versions of one reference never overlap`));
  };
  /** Renames a document and its chunks, each chunk id made again for the new key as the Postgres store does. */
  const rename = (collection: string, from: string, to: string, set: Partial<Doc>) => {
    const d = documents.get(docKey(collection, from));
    if (d === undefined) return;
    documents.delete(docKey(collection, from));
    documents.set(docKey(collection, to), { ...d, ...set, source: to });
    const seen = new Map<string, number>();
    const own = chunks.filter((r) => r.collection === collection && r.source === from).sort((a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : 1));
    const renamed = new Map(
      own.map((r) => {
        const key = `${r.location}\n${r.body}`;
        const repeat = seen.get(key) ?? 0;
        seen.set(key, repeat + 1);
        return [r.id, chunkId(to, r.location, r.body, repeat)];
      }),
    );
    chunks = chunks.map((r) => (r.collection === collection && r.source === from ? { ...r, source: to, id: renamed.get(r.id) ?? r.id } : r));
  };
  const forget = (collection: string, gone: readonly Doc[]): number => {
    gone.forEach((d) => documents.delete(docKey(collection, d.source)));
    chunks = chunks.filter((r) => !(r.collection === collection && gone.some((d) => d.source === r.source)));
    return gone.length;
  };

  return {
    snapshotCollections: async (scope, copies) => {
      requireAdmin(scope, "snapshot_collections");
      if (copies.some((c) => collections.has(c.name) || !collections.has(c.from))) throw new Error("invalid snapshot");
      for (const copy of copies) {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        collections.set(copy.name, { ...collections.get(copy.from)!, name: copy.name, snapshot: true });
        for (const doc of [...documents.values()].filter((d) => d.collection === copy.from)) documents.set(docKey(copy.name, doc.source), { ...doc, collection: copy.name });
        chunks.push(...chunks.filter((c) => c.collection === copy.from).map((c) => ({ ...c, collection: copy.name })));
      }
    },
    rows: () => chunks,
    status: async () => ({ vector: "0.8.7", unaccent: "1.1", dimension, collections: collections.size, unindexed: [] }),
    ensureSchema: async (d) => {
      dimension ??= d;
    },
    collections: async (scope) =>
      [...collections.values()]
        .filter((c) => canRead(scope, c.name))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((c) => ({
          ...c,
          documents: [...documents.values()].filter((d) => d.collection === c.name && sees(scope, c.name, d.source)).length,
          chunks: chunks.filter((r) => r.collection === c.name && sees(scope, c.name, r.source)).length,
        })),
    collectionInfos: async (scope) => [...collections.values()].filter((c) => canRead(scope, c.name)).sort((a, b) => a.name.localeCompare(b.name)),
    createCollection: async (scope, row) => {
      requireAdmin(scope, "create_collection");
      if (collections.has(row.name)) return false;
      collections.set(row.name, { ...row, created: "2026-01-01T00:00:00.000Z", spent_tokens: 0, spent_neurons: 0 });
      return true;
    },
    // Every collection made here has its own index: there is no older one to build.
    ensureIndex: async (scope) => {
      requireAdmin(scope, "create_collection");
      return false;
    },
    setProvider: async (scope, name, setting) => {
      requireAdmin(scope, "create_collection");
      const row = collections.get(name);
      if (row === undefined) return false;
      const { provider_probe: _old, ...rest } = row;
      collections.set(name, { ...rest, ...setting });
      return true;
    },
    addSpent: async (scope, name, usage) => {
      requireWrite(scope, name);
      const row = collections.get(name);
      if (row !== undefined) collections.set(name, { ...row, spent_tokens: row.spent_tokens + usage.tokens, spent_neurons: Math.round((row.spent_neurons + usage.neurons) * 1e6) / 1e6 });
    },
    dropCollection: async (scope, name) => {
      requireAdmin(scope, "drop_collection");
      if (!collections.has(name)) return undefined;
      const docs = [...documents.entries()].filter(([, d]) => d.collection === name);
      const gone = chunks.filter((r) => r.collection === name).length;
      docs.forEach(([k]) => documents.delete(k));
      chunks = chunks.filter((r) => r.collection !== name);
      collections.delete(name);
      return { documents: docs.length, chunks: gone };
    },
    document: async (scope, c, s) => {
      const d = visibleDoc(scope, c, s);
      return d === undefined ? undefined : docRow(d);
    },
    chunkIds: async (scope, c, s) => new Set(chunks.filter((r) => r.collection === c && r.source === s && sees(scope, c, s)).map((r) => r.id)),
    saveDocument: async (scope, collection, document, list: readonly ChunkToStore[]): Promise<SaveResult> => {
      requireWrite(scope, collection);
      requirePartition(scope, document);
      const keep = list.filter((c) => c.embedding === undefined).map((c) => c.id);
      const there = new Set(chunks.filter((r) => r.collection === collection && r.source === document.source).map((r) => r.id));
      const missing = keep.filter((id) => !there.has(id));
      if (missing.length > 0) return { saved: false, missing };
      refuseOverlap(collection, document.source, document);
      documents.set(docKey(collection, document.source), { ...document, collection, indexed: "2026-01-01T00:00:00.000Z", verified: verifiedAt() });
      const ids = new Set(list.map((c) => c.id));
      const before = chunks.length;
      chunks = chunks.filter((r) => !(r.collection === collection && r.source === document.source && !ids.has(r.id)));
      const removed = before - chunks.length;
      let added = 0;
      for (const c of list) {
        const at = chunks.findIndex((r) => r.collection === collection && r.id === c.id);
        if (at >= 0) chunks[at] = { ...(chunks[at] as Row), ordinal: c.ordinal, ...(c.embedding === undefined ? {} : { embedding: c.embedding }) };
        else if (c.embedding !== undefined) {
          chunks.push({ collection, source: document.source, id: c.id, ordinal: c.ordinal, location: c.location, body: c.body, embedding: c.embedding });
          added += 1;
        }
      }
      return { saved: true, added, kept: keep.length, removed };
    },
    describeDocument: async (scope, collection, source, d) => {
      requireWrite(scope, collection);
      requirePartition(scope, d);
      const doc = visibleDoc(scope, collection, source, "write");
      if (doc === undefined) return false;
      refuseOverlap(collection, source, d);
      const { valid_from: _from, valid_to: _to, ...rest } = doc;
      documents.set(docKey(collection, source), { ...rest, ...d, origin: d.origin ?? doc.origin, verified: verifiedAt() });
      return true;
    },
    verifyDocuments: async (scope, collection, sources) => {
      requireWrite(scope, collection);
      for (const source of sources) {
        const doc = visibleDoc(scope, collection, source, "write");
        if (doc !== undefined) documents.set(docKey(collection, source), { ...doc, verified: verifiedAt() });
      }
    },
    adoptUnversioned: async (scope, collection, ref, key) => {
      requireWrite(scope, collection);
      const doc = visibleDoc(scope, collection, ref, "write");
      if (doc === undefined || doc.ref !== ref || doc.version !== undefined || documents.has(docKey(collection, key))) return false;
      rename(collection, ref, key, {});
      return true;
    },
    migrateCollection: async (scope, name, sourceKind, rekey): Promise<MigrationOutcome> => {
      requireAdmin(scope, "a source migration");
      const row = collections.get(name);
      if (row === undefined) return { status: "missing" };
      if (row.source_kind !== null) return { status: "already", source_kind: row.source_kind };
      const docs = [...documents.values()].filter((d) => d.collection === name).sort((a, b) => (a.source < b.source ? -1 : 1));
      const mapped = docs.map((d) => ({ d, m: rekey(d.source) }));
      const bad = mapped.filter((x) => !x.m.ok);
      const first = bad[0];
      if (first !== undefined && !first.m.ok) return { status: "refused", unmapped: bad.length, error: `${bad.length} of the ${docs.length} sources cannot be given a ${sourceKind} reference; the first, ${JSON.stringify(first.d.source)}: ${first.m.error}` };
      const keys = new Map<string, string>();
      for (const { d, m } of mapped) {
        if (!m.ok) continue;
        const before = keys.get(m.value.key);
        if (before !== undefined) return { status: "refused", error: `${JSON.stringify(before)} and ${JSON.stringify(d.source)} would both become ${m.value.key}` };
        keys.set(m.value.key, d.source);
      }
      collections.set(name, { ...row, source_kind: sourceKind });
      let moved = 0;
      for (const { d, m } of mapped) {
        if (!m.ok) continue;
        moved += chunks.filter((r) => r.collection === name && r.source === d.source).length;
        rename(name, d.source, m.value.key, { source_kind: sourceKind, ref: m.value.ref, ...(m.value.origin === undefined ? {} : { origin: m.value.origin }) });
      }
      return { status: "migrated", documents: mapped.length, chunks: moved };
    },
    verification: async (scope) =>
      [...collections.values()]
        .filter((c) => canRead(scope, c.name))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((c) => {
          const docs = [...documents.values()].filter((d) => d.collection === c.name && sees(scope, c.name, d.source));
          const current = docs.filter((d) => d.valid_to === undefined || d.valid_to > verifiedAt().slice(0, 10));
          const verified = current.flatMap((d) => (d.verified === undefined ? [] : [d.verified])).sort();
          return {
            name: c.name,
            ...(c.snapshot ? { snapshot: true as const } : {}),
            source_kind: c.source_kind,
            documents: docs.length,
            never_verified: current.filter((d) => d.verified === undefined).length,
            ...(verified[0] === undefined ? {} : { oldest_verified: verified[0] }),
          };
        }),
    documentInfos: async (scope, collection, sources) =>
      new Map(sources.flatMap((source) => { const d = visibleDoc(scope, collection, source); return d === undefined ? [] : [[source, infoOf(d)] as const]; })),
    removeSources: async (scope, collection, path) => {
      requireWrite(scope, collection);
      return forget(collection, [...documents.values()].filter((d) => d.collection === collection && under(pathOf(d), path) && sees(scope, collection, d.source, "write")));
    },
    removeDocuments: async (scope, collection, sources) => {
      requireWrite(scope, collection);
      return forget(collection, [...documents.values()].filter((d) => d.collection === collection && sources.includes(d.source) && sees(scope, collection, d.source, "write")));
    },
    prune: async (scope, collection, folder, { present, recursive }) => {
      requireWrite(scope, collection);
      return forget(
        collection,
        [...documents.values()].filter((d) => {
          const path = pathOf(d);
          const below = path.startsWith(folder) ? path.slice(folder.length) : "";
          return d.collection === collection && below.startsWith("/") && !present.has(path) && !below.includes("/.") && (recursive || !below.slice(1).includes("/")) && sees(scope, collection, d.source, "write");
        }),
      );
    },
    documents: async (scope, collection, { prefixes, filter, limit, offset }) => {
      const all = [...documents.values()]
        .filter((d) => d.collection === collection && prefixed(d.source, prefixes) && (filter === undefined || passes(d, filter)) && sees(scope, collection, d.source))
        .sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
      return { total: all.length, rows: all.slice(offset, offset + limit).map(docRow) };
    },
    exportDocuments: async (scope, collection, { prefixes, after, limit }) =>
      [...documents.values()]
        .filter((d) => d.collection === collection && prefixed(d.source, prefixes) && (after === undefined || d.source > after) && sees(scope, collection, d.source))
        .sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0))
        .slice(0, limit)
        .map((d): ExportedDocument => ({
          ...docRow(d),
          chunkRows: chunks
            .filter((r) => r.collection === collection && r.source === d.source)
            .sort((a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : 1))
            .map((r) => ({ ordinal: r.ordinal, location: r.location, body: r.body, embedding: r.embedding })),
        })),
    followCursor: async (feed, layer) => cursors.get(`${feed}\u0000${layer}`),
    saveFollowCursor: async (feed, layer, cursor) => {
      const key = `${feed}\u0000${layer}`;
      cursors.set(key, Math.max(cursors.get(key) ?? cursor, cursor));
    },
    clearFollowCursor: async (feed, layer) => void cursors.delete(`${feed}\u0000${layer}`),
    nearest: async (access, scope, embedding, limit) =>
      chunks
        .filter((r) => inScope(access, r, scope))
        .map((r) => ({ collection: r.collection, id: r.id, value: cosine(r.embedding, embedding) }))
        .sort((a, b) => b.value - a.value)
        .slice(0, limit),
    similar: async (scope, { collection, source, candidates, sample }) => {
      // The same rules as the SQL (domain/similar.ts), by brute force: chunks in reading order, a long document sampled by position.
      const inOrder = (name: string) =>
        chunks.filter((r) => r.collection === collection && r.source === name && sees(scope, collection, name)).sort((a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : 1));
      const own = inOrder(source);
      const compared = samplePositions(own.length, sample).map((i) => own[i] as Row);
      const outside = chunks.filter((r) => r.collection === collection && r.source !== source && sees(scope, collection, r.source));
      const found = new Set<string>();
      for (const c of compared) {
        outside
          .map((r) => ({ source: r.source, value: cosine(r.embedding, c.embedding) }))
          .sort((a, b) => b.value - a.value)
          .slice(0, candidates)
          .forEach((hit) => found.add(hit.source));
      }
      const documents = [...found].flatMap((name): Compared[] => {
        const all = inOrder(name);
        const kept = samplePositions(all.length, sample).map((i) => all[i] as Row);
        const result = compare(compared.map((c) => kept.map((k) => cosine(c.embedding, k.embedding))));
        const top = result === undefined ? undefined : { chunk: kept[result.best.column] as Row, sourceChunk: compared[result.best.row] as Row };
        if (result === undefined || top === undefined) return [];
        return [
          {
            source: name,
            chunks: all.length,
            forward: result.forward,
            backward: result.backward,
            best: { value: result.best.value, chunk: { id: top.chunk.id, location: top.chunk.location }, sourceChunk: { id: top.sourceChunk.id, location: top.sourceChunk.location } },
          },
        ];
      });
      return { chunks: own.length, compared: compared.length, documents };
    },
    matching: async (access, scope, text, limit) => {
      const q = words(text);
      return chunks
        .filter((r) => inScope(access, r, scope))
        .map((r) => ({ collection: r.collection, id: r.id, value: [...words(r.body)].filter((w) => q.has(w)).length }))
        .filter((h) => h.value > 0)
        .sort((a, b) => b.value - a.value || a.id.localeCompare(b.id))
        .slice(0, limit);
    },
    chunks: async (scope, keys) =>
      keys.flatMap((k) =>
        chunks
          .filter((r) => r.collection === k.collection && r.id === k.id && sees(scope, r.collection, r.source))
          .map(({ embedding: _e, ...r }) => {
            const d = documents.get(docKey(r.collection, r.source));
            return { ...r, document: d === undefined ? { meta: {} } : infoOf(d) };
          }),
      ),
    range: async (scope, c, s, from, to): Promise<readonly StoredChunk[]> => chunks.filter((r) => r.collection === c && r.source === s && r.ordinal >= from && r.ordinal <= to && sees(scope, c, s)).sort((a, b) => a.ordinal - b.ordinal),
  };
};

/** A deterministic bag-of-words embedding: texts sharing words point the same way. */
export const fakeEmbed = (text: string, dimension = 64): number[] => {
  const v = Array.from({ length: dimension }, () => 0);
  for (const w of words(text)) {
    let h = 2166136261;
    for (const ch of w) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619);
    v[Math.abs(h) % dimension] = (v[Math.abs(h) % dimension] ?? 0) + 1;
  }
  return v;
};

/** Relevance as the share of the query's words a text holds. */
export const fakeRerankScore = (query: string, text: string): number => {
  const q = words(query);
  const t = words(text);
  return q.size === 0 ? 0 : [...q].filter((w) => t.has(w)).length / q.size;
};

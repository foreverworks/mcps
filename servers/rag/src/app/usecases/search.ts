import { fuse, fuseInOrder } from "../../domain/rrf.js";
import { asAppError, describeFailure, fail, inputError } from "../../domain/errors.js";
import { sourceKindNamed } from "../../domain/sources/index.js";
import { preferRecent } from "../../domain/sources/recency.js";
import { parseWhere, type DocumentFilter } from "../../domain/sources/where.js";
import { notIndexed, type Scope } from "../../domain/scope.js";
import type { CollectionInfo, Deps, DocumentInfo, EmbeddingModel, Hit, InferenceTrace, SearchScope } from "../ports.js";
import { documentNamed, findCollection, modelFor, originalOf, pathPrefixes } from "./collections.js";

export type SearchArgs = {
  readonly query: string;
  /** Other phrasings of the same question; each is retrieved like the query, and the reranker reads the merged candidates against the query. */
  readonly also?: readonly string[] | undefined;
  readonly collections?: readonly string[] | undefined;
  readonly sourcePrefix?: string | undefined;
  /** Conditions on the documents' metadata (domain/sources/where.ts). */
  readonly where?: unknown;
  /** The day whose versions a kind with intervals is read at; today when not given. */
  readonly asOf?: string | undefined;
  /** Moves newer documents up a little, after the reranker (domain/sources/recency.ts). */
  readonly preferRecent?: boolean | undefined;
  readonly limit: number;
  readonly candidates: number;
  readonly rerank: boolean;
  readonly maxChars: number;
};

/** How deep each retriever looks before fusion; the reranker then reads the best `candidates` of the fused list. */
const RETRIEVE = 50;

const keyOf = (h: { readonly collection: string; readonly id: string }): string => `${h.collection}\u0000${h.id}`;

/**
 * Scores every text against the query, in requests of at most the batch the
 * endpoint takes; a cross-encoder scores each pair on its own, so the batches'
 * scores compare. Best first, each naming its index in `texts`.
 */
const rerankAll = async (deps: Deps, query: string, texts: readonly string[]): Promise<readonly { readonly index: number; readonly score: number }[]> => {
  const out: { index: number; score: number }[] = [];
  for (let i = 0; i < texts.length; i += deps.settings.rerankBatch) {
    const scores = await deps.reranker.rerank(query, texts.slice(i, i + deps.settings.rerankBatch));
    out.push(...scores.map((s) => ({ index: s.index + i, score: s.score })));
  }
  return out.sort((a, b) => b.score - a.score);
};

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/u, "")} …`);

/** The collections in scope grouped by the model that embeds their questions, in the order they were named. */
const byModel = async (deps: Deps, collections: readonly CollectionInfo[]) => {
  const models = await Promise.all(collections.map((c) => modelFor(deps, c)));
  const groups = new Map<string, { readonly model: EmbeddingModel; readonly collections: CollectionInfo[] }>();
  collections.forEach((c, i) => {
    const model = models[i] as EmbeddingModel;
    const group = groups.get(model.name) ?? { model, collections: [] };
    group.collections.push(c);
    groups.set(model.name, group);
  });
  return [...groups.values()];
};

/** The ranked lists of one phrasing: each model's nearest chunks, then the full-text matches. */
const listsFor = async (deps: Deps, access: Scope, groups: Awaited<ReturnType<typeof byModel>>, names: readonly string[], scope: Omit<SearchScope, "collections">, phrasing: string, inference: InferenceTrace[]) => {
  // The full-text half gives up past its time bound (a question of only frequent words over a large
  // collection); the vector half then stands alone and the reply says so.
  let textTimedOut = false;
  const [nearest, matching] = await Promise.all([
    Promise.all(
      groups.map(async ({ model, collections }) => {
        // Local inference was asked for (or required): a model with no local endpoint cannot give it, and must not quietly go to its provider.
        if (deps.inference === undefined && model.remoteOnly !== undefined)
          return fail(inputError(`the ${model.name} model has no local endpoint (RAG_EMBED_URL is not set): it embeds at ${model.remoteOnly} only, so this search cannot run with local inference; leave local_inference off`));
        const embedded = deps.inference === undefined ? undefined : await deps.inference.embed(model, [phrasing], collections[0]?.dimension ?? 0);
        if (embedded !== undefined) inference.push(embedded.trace);
        const [vector] = embedded?.vectors ?? await model.embedder.embed([phrasing], { prompt: model.queryPrompt });
        if (vector === undefined) return fail({ kind: "model", endpoint: "embed", message: `no vector for the query from ${model.name}` });
        const odd = collections.find((c) => c.dimension !== vector.length);
        if (odd !== undefined) return fail({ kind: "mismatch", message: `collection "${odd.name}" holds ${odd.dimension}-dimension vectors, and ${model.name} embedded the question in ${vector.length}` });
        return deps.store.nearest(access, { ...scope, collections: collections.map((c) => c.name) }, vector, RETRIEVE);
      }),
    ),
    deps.store.matching(access, { ...scope, collections: names }, phrasing, RETRIEVE).catch((thrown: unknown): Hit[] => {
      const e = asAppError(thrown);
      if (e?.kind !== "database" || e.code !== "57014") throw thrown;
      textTimedOut = true;
      return [];
    }),
  ]);
  return { nearest, matching, textTimedOut };
};

/** The day a search reads, as YYYY-MM-DD in UTC. */
const today = (now: Date): string => now.toISOString().slice(0, 10);

/**
 * Which documents a search reads: those that meet `where`, every collection's kind declaring its fields, and,
 * in a collection of a kind with intervals, the version in force on `asOf` (today unless named). Undefined
 * when nothing narrows it: no conditions and no collection with intervals, so the store reads the chunks
 * alone, exactly as before kinds.
 */
export const filterFor = (collections: readonly Pick<CollectionInfo, "name" | "source_kind">[], where: unknown, asOf: string | undefined, now: Date): DocumentFilter | undefined => {
  const scope = collections.map((c) => ({ collection: c.name, kind: sourceKindNamed(c.source_kind) }));
  const conditions = parseWhere(where, scope);
  if (!conditions.ok) return fail(inputError(conditions.error));
  const intervals = scope.some((c) => c.kind?.versioning === "intervals");
  if (conditions.value.length === 0 && !intervals) return undefined;
  return { conditions: conditions.value, ...(intervals ? { asOf: asOf ?? today(now) } : {}) };
};

/** A hit's document as a reader needs it: its reference, kind, version, metadata, validity and where its original is. */
export const documentFields = (document: DocumentInfo) => {
  const original = originalOf(document);
  return {
    ...(document.ref === undefined ? {} : { ref: document.ref }),
    ...(document.source_kind === undefined ? {} : { source_kind: document.source_kind }),
    ...(document.version === undefined ? {} : { version: document.version }),
    ...(document.source_kind === undefined ? {} : { meta: document.meta }),
    ...(document.valid_from === undefined ? {} : { valid_from: document.valid_from }),
    ...(document.valid_to === undefined ? {} : { valid_to: document.valid_to }),
    ...(original === undefined ? {} : { original }),
  };
};

/**
 * Hybrid search: the query's nearest chunks by embedding and its full-text
 * matches (any of its words, accents ignored), fused by reciprocal rank, and
 * the best candidates read again by the reranker, which decides the order.
 * Collections built with different models are searched each with its own:
 * the question is embedded once per model (with the prompt that model gives
 * questions), and each model's nearest chunks are one more ranked list in
 * the fusion, since their similarities do not compare.
 * Other phrasings of the question (`also`: a translation into the documents'
 * language, a keyword version) are each retrieved and fused the same way, in
 * parallel; their fused lists are fused again, the query's first on ties, and
 * the reranker reads those candidates against the query as asked.
 * If the reranker fails the fused order stands and the reply says so.
 * A search leaves the collections in `deps.localOnly` and `deps.namedOnly` out
 * unless it names them, and when its scope holds a local-only one, the
 * question, the passages and the candidates go through the local models only
 * (the reply says `local_only`), whatever `deps.inference` is: a caller cannot
 * choose otherwise.
 * `where` and `as_of` narrow the documents read (filterFor); `prefer_recent`
 * moves newer documents up a little once the order is decided.
 */
export const search = async (deps: Deps, access: Scope, args: SearchArgs) => {
  const start = performance.now();
  const inference: InferenceTrace[] = [];
  const query = args.query.trim();
  if (query.length === 0) return fail(inputError("the query is empty"));
  const also = [...new Set((args.also ?? []).map((a) => a.trim()).filter((a) => a.length > 0 && a !== query))];
  // The collections the scope reads: with none named, every one of them (snapshots, local-only and named-only aside).
  const all = await deps.store.collectionInfos(access);
  // Local-only and named-only collections are searched when named, like snapshots.
  const regular = all.filter((c) => !c.snapshot && !deps.localOnly.has(c.name) && !deps.namedOnly.has(c.name));
  const byDefault = args.collections === undefined || args.collections.length === 0;
  const names = byDefault ? regular.map((c) => c.name) : [...new Set(args.collections ?? [])];
  const leftOut = byDefault ? all.filter((c) => !c.snapshot && deps.localOnly.has(c.name)).map((c) => c.name) : [];
  const leftOutNamed = byDefault ? all.filter((c) => !c.snapshot && !deps.localOnly.has(c.name) && deps.namedOnly.has(c.name)).map((c) => c.name) : [];
  const leftOutReply = { ...(leftOut.length === 0 ? {} : { left_out_local_only: leftOut }), ...(leftOutNamed.length === 0 ? {} : { left_out_named_only: leftOutNamed }) };
  if (names.length === 0) {
    return {
      query,
      results: [],
      ...leftOutReply,
      note: leftOut.length + leftOutNamed.length > 0
        ? "every collection is local-only (RAG_LOCAL_ONLY_COLLECTIONS) or searched only when named (RAG_NAMED_ONLY_COLLECTIONS), and a search leaves those out unless it names them"
        : "there are no collections yet",
    };
  }
  // Any local-only collection in scope keeps the whole search on this machine: the question, the
  // other collections' passages and the rerank candidates all go through the local models only,
  // whatever the query provider or the call's options say.
  const localOnly = names.filter((name) => deps.localOnly.has(name));
  const local = localOnly.length === 0 ? deps : { ...deps, inference: undefined, inferenceForOptions: undefined };
  const found = await Promise.all(names.map((name) => findCollection(local, access, name)));
  const filter = filterFor(found, args.where, args.asOf, deps.now());
  const groups = await byModel(local, found);
  const scope = { sourcePrefixes: pathPrefixes(args.sourcePrefix), filter };
  const perPhrasing = await Promise.all([query, ...also].map((p) => listsFor(local, access, groups, names, scope, p, inference)));
  const textNote = perPhrasing.some((p) => p.textTimedOut) ? "the full-text half ran past its time bound and was left out; results come from the vector half" : undefined;
  const keep = Math.max(args.candidates, args.limit);
  // One ranked list per model, then the full-text one: a chunk is in at most one of the first.
  const fusedEach = perPhrasing.map(({ nearest, matching }) => fuse([...nearest, matching].map((hits) => hits.map(keyOf))));
  const merged = fusedEach.length === 1 ? (fusedEach[0] ?? []) : fuseInOrder(fusedEach.map((f) => f.slice(0, RETRIEVE).map((x) => x.key)));
  const fused = merged.slice(0, keep);
  if (fused.length === 0) return { query, collections: names, ...(localOnly.length === 0 ? {} : { local_only: localOnly }), ...leftOutReply, results: [] };
  // Scores shown come from the query's own lists (and the first phrasing that found a chunk the query did not).
  const { nearest } = perPhrasing[0] ?? { nearest: [] };
  const textList = nearest.length;
  const ranksOf = new Map<string, readonly (number | undefined)[]>();
  for (const f of fusedEach) for (const x of f) if (!ranksOf.has(x.key)) ranksOf.set(x.key, x.ranks);
  const valueOf = (hits: readonly Hit[]) => new Map(hits.map((h) => [keyOf(h), h.value]));
  const similarity = valueOf(perPhrasing.flatMap((p) => p.nearest.flat()).reverse());
  const rank = valueOf(perPhrasing.flatMap((p) => p.matching).reverse());
  const rows = new Map((await deps.store.chunks(access, fused.map((f) => { const [collection = "", id = ""] = f.key.split("\u0000"); return { collection, id }; }))).map((c) => [keyOf(c), c]));
  const candidates = fused.flatMap((f) => { const chunk = rows.get(f.key); return chunk === undefined ? [] : [{ fused: f, chunk, ranks: ranksOf.get(f.key) ?? [] }]; });

  const vectorRank = (ranks: readonly (number | undefined)[]) => ranks.slice(0, textList).find((r) => r !== undefined);
  let order = candidates.map((c, i) => ({ ...c, rerank: undefined as number | undefined, i }));
  let rerankNote: string | undefined;
  if (args.rerank && candidates.length > 1) {
    try {
      const texts = candidates.map((c) => c.chunk.body);
      const ranked = local.inference === undefined ? undefined : await local.inference.rerank(query, texts);
      if (ranked !== undefined) inference.push(ranked.trace);
      const scores = ranked?.scores ?? await rerankAll(local, query, texts);
      order = scores.flatMap((s) => { const c = candidates[s.index]; return c === undefined ? [] : [{ ...c, rerank: s.score, i: s.index }]; });
    } catch (thrown) {
      rerankNote = `the reranker failed (${describeFailure(thrown)}); results are in fused order`;
    }
  }
  const recency = new Map<string, number>();
  if (args.preferRecent === true) {
    const dated = preferRecent(order, (c) => {
      const field = sourceKindNamed(c.chunk.document.source_kind)?.recency;
      const value = field === undefined ? undefined : c.chunk.document.meta[field];
      return typeof value === "string" ? value : undefined;
    }, deps.now());
    order = dated.map((d) => d.item);
    for (const d of dated) if (d.recency > 0) recency.set(keyOf(d.item.chunk), Math.round(d.recency * 10_000) / 10_000);
  }
  const result = (c: (typeof order)[number]) => ({
    collection: c.chunk.collection,
    id: c.chunk.id,
    source: c.chunk.source,
    ...documentFields(c.chunk.document),
    location: c.chunk.location,
    text: clip(c.chunk.body, args.maxChars),
    scores: {
      ...(c.rerank === undefined ? {} : { rerank: Math.round(c.rerank * 10_000) / 10_000 }),
      fused: Math.round(c.fused.score * 100_000) / 100_000,
      ...(similarity.has(keyOf(c.chunk)) ? { similarity: Math.round((similarity.get(keyOf(c.chunk)) ?? 0) * 10_000) / 10_000 } : {}),
      ...(rank.has(keyOf(c.chunk)) && c.ranks[textList] !== undefined ? { text_rank: c.ranks[textList] } : {}),
      ...(vectorRank(c.ranks) === undefined ? {} : { vector_rank: vectorRank(c.ranks) }),
      ...(recency.has(keyOf(c.chunk)) ? { recency: recency.get(keyOf(c.chunk)) } : {}),
    },
  });
  return {
    query,
    ...(inference.length === 0 ? {} : { inference, elapsed_ms: Math.round(performance.now() - start) }),
    ...(also.length === 0 ? {} : { also }),
    collections: names,
    ...(localOnly.length === 0 ? {} : { local_only: localOnly }),
    ...leftOutReply,
    ...(groups.length > 1 ? { embedding_models: groups.map((g) => ({ name: g.model.name, collections: g.collections.map((c) => c.name) })) } : {}),
    ...(filter?.asOf === undefined ? {} : { as_of: filter.asOf }),
    candidates: candidates.length,
    reranked: args.rerank && rerankNote === undefined && candidates.length > 1,
    ...(args.preferRecent === true ? { preferred_recent: true } : {}),
    ...(rerankNote === undefined && textNote === undefined ? {} : { note: [textNote, rerankNote].filter((n) => n !== undefined).join("; ") }),
    results: order.slice(0, args.limit).map(result),
  };
};

/** The chunks before and after a hit in its document, the hit included and marked. */
export const expand = async (deps: Deps, scope: Scope, args: { readonly collection: string; readonly id: string; readonly before: number; readonly after: number }) => {
  const [hit] = await deps.store.chunks(scope, [{ collection: args.collection, id: args.id }]);
  if (hit === undefined) return fail({ kind: "not_found", message: `no chunk ${args.id} in collection "${args.collection}"` });
  const rows = await deps.store.range(scope, args.collection, hit.source, Math.max(0, hit.ordinal - args.before), hit.ordinal + args.after);
  return {
    collection: args.collection,
    source: hit.source,
    ...documentFields(hit.document),
    chunks: rows.map((r) => ({ id: r.id, ordinal: r.ordinal, location: r.location, ...(r.id === hit.id ? { hit: true } : {}), text: r.body })),
  };
};

/** A document's text as stored, chunk by chunk from `from`, until `maxChars` is reached. */
export const readDocument = async (deps: Deps, scope: Scope, args: { readonly collection: string; readonly source: string; readonly from: number; readonly maxChars: number }) => {
  const document = await documentNamed(deps, scope, args.collection, args.source);
  if (document === undefined) return fail(notIndexed(args.source, args.collection));
  const { source } = document;
  const rows = await deps.store.range(scope, args.collection, source, args.from, args.from + 199);
  const out: { ordinal: number; location: string; text: string }[] = [];
  let size = 0;
  for (const r of rows) {
    if (out.length > 0 && size + r.body.length > args.maxChars) break;
    out.push({ ordinal: r.ordinal, location: r.location, text: r.body });
    size += r.body.length;
  }
  const last = out.at(-1)?.ordinal ?? args.from - 1;
  return {
    collection: args.collection,
    source,
    ...documentFields(document),
    chunks_total: document.chunks,
    from: args.from,
    chunks: out,
    ...(last + 1 < document.chunks ? { next_from: last + 1 } : {}),
  };
};

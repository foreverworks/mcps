import { configError, describeFailure, fail } from "../../domain/errors.js";
import { CLOUDFLARE_RERANK_MODELS } from "../../domain/provider.js";
import { rightsReport } from "../../domain/rights.js";
import { canRead, type Scope, seesLayer } from "../../domain/scope.js";
import { sourceKindNamed } from "../../domain/sources/index.js";
import type { Deps, EmbeddingModel, Verification } from "../ports.js";
import { LOCAL_ENDPOINT_TIMEOUT_MS, modelId } from "../configured.js";
import { describeModel } from "./collections.js";

/** One part's answer: what it says, or why it could not say it. */
const part = async <T extends object>(read: () => Promise<T>): Promise<({ readonly ok: true } & T) | { readonly ok: false; readonly error: string }> => {
  try {
    return { ok: true, ...(await read()) };
  } catch (thrown) {
    return { ok: false, error: describeFailure(thrown) };
  }
};

/**
 * What a model whose identity and dimension are configured (not asked of its local endpoint) has at that
 * endpoint: it answers with the model the configuration names, or it does not. Reported on its own, as a
 * search can be answered without it. Nothing for a model that is described by asking its endpoint, where
 * the endpoint failing is the model failing.
 */
const localEndpoint = async (m: EmbeddingModel) => {
  const { localInfo } = m;
  if (localInfo === undefined) return undefined;
  const [configured, served] = await Promise.all([part(() => m.embedder.info()), part(async () => ({ id: modelId(await localInfo({ signal: AbortSignal.timeout(LOCAL_ENDPOINT_TIMEOUT_MS) })) }))]);
  if (!served.ok) return { ok: false as const, error: served.error };
  if (configured.ok && configured.model !== served.id) return { ok: false as const, error: `it serves ${served.id}, and RAG_EMBED_IDENTITY says ${configured.model}` };
  return { ok: true as const };
};

const DAY_MS = 86_400_000;

/**
 * Each collection's kind and what feeders have confirmed of it: documents never confirmed since a migration,
 * and the oldest confirmation, which is a problem when it is older than the kind allows. A collection with no
 * kind is a problem of its own. Snapshots are frozen, and nothing is expected to confirm them.
 */
export const sourcesReport = (rows: readonly Verification[], now: Date) => {
  const collections = rows.map((r) => {
    const kind = sourceKindNamed(r.source_kind);
    const stale =
      kind !== undefined && r.snapshot !== true && r.oldest_verified !== undefined && now.getTime() - Date.parse(r.oldest_verified) > kind.staleAfterDays * DAY_MS;
    return {
      name: r.name,
      source_kind: r.source_kind,
      ...(r.snapshot ? { snapshot: true as const } : {}),
      documents: r.documents,
      never_verified: r.never_verified,
      ...(r.oldest_verified === undefined ? {} : { oldest_verified: r.oldest_verified }),
      ...(stale && kind !== undefined ? { stale: `not confirmed by its feeder for more than ${kind.staleAfterDays} days` } : {}),
    };
  });
  const problems = [
    ...collections.filter((c) => c.source_kind === null).map((c) => `collection ${c.name} has no source kind: it was made before kinds and is not migrated (RAG_SOURCE_MIGRATION_FILE)`),
    ...collections.flatMap((c) => (c.stale === undefined ? [] : [`collection ${c.name} (${c.source_kind ?? ""}): the oldest document was confirmed at ${c.oldest_verified ?? ""}, ${c.stale}`])),
  ];
  return { collections, problems };
};

/**
 * Whether search and indexing can work: the database with its extensions and
 * tables, each embed endpoint with its model and dimension, the rerank
 * endpoint, and the text extractors on PATH. ok means the database, every
 * embedding model and the reranker answer; a missing extractor is listed under
 * problems, since only the files that need it fail.
 *
 * A model or a reranker that only a remote provider serves (no local endpoint
 * is configured) is described from its configuration and answers nothing: ok
 * then also means the provider's settings are all there, which is read without
 * calling it, so health spends none of the provider's units.
 *
 * It says only what the caller's scope reads: the collections it reads and the counts of what it sees there,
 * the follows into those collections of layers it sees, the migration entries of those collections. An
 * administrator sees all of it, and the clients the rights file names.
 */
export const checkHealth = async (deps: Deps, scope: Scope) => {
  const [rawDatabase, models, rerank, tools, providers, existing, verification] = await Promise.all([
    part(() => deps.store.status()),
    part(async () => ({ list: await Promise.all(deps.models().map(async (m) => ({ m, described: await part(() => describeModel(m)), local: await localEndpoint(m) }))) })),
    part(async () => {
      if (deps.hostedRerank === undefined) return deps.reranker.info();
      const { provider, model } = deps.hostedRerank;
      if (!(CLOUDFLARE_RERANK_MODELS as readonly string[]).includes(model)) return fail(configError(`RAG_CLOUDFLARE_RERANK_MODEL "${model}" is not a supported relevance model: ${CLOUDFLARE_RERANK_MODELS.join(", ")}`, "RAG_CLOUDFLARE_RERANK_MODEL"));
      return { model, provider };
    }),
    deps.extractor.tools(),
    Promise.all(Object.entries(deps.providers).map(async ([name, p]) => ({ name, missing: await p.missing() }))),
    part(async () => ({ names: (await deps.store.collectionInfos(scope)).map((c) => c.name) })),
    part(async () => ({ rows: await deps.store.verification(scope) })),
  ]);
  // The tables' own state names collections: an administrator sees it whole, anyone else only what it reads.
  const database = !rawDatabase.ok || scope.admin
    ? rawDatabase
    : { ...rawDatabase, collections: existing.ok ? existing.names.length : 0, unindexed: rawDatabase.unindexed.filter((name) => canRead(scope, name)) };
  const sources = verification.ok ? sourcesReport(verification.rows, deps.now()) : undefined;
  const fullMigration = deps.migration?.status();
  const migration = fullMigration === undefined || scope.admin ? fullMigration : { ...fullMigration, entries: fullMigration.entries.filter((e) => canRead(scope, e.collection)) };
  const migrationProblems = (migration?.entries ?? []).flatMap((e) =>
    e.status === "failed" ? [`source migration of ${e.collection} to ${e.source_kind} (${e.rule}): ${e.error}`] : e.status === "missing" ? [`source migration: RAG_SOURCE_MIGRATION_FILE names collection ${e.collection}, which does not exist`] : [],
  );
  const localOnly = [...deps.localOnly].filter((name) => scope.admin || canRead(scope, name)).sort();
  // Informational: a collection can be created later and is covered from then on. Left out when the database did not answer.
  const unknown = existing.ok ? localOnly.filter((name) => !existing.names.includes(name)) : [];
  const namedOnly = [...deps.namedOnly].filter((name) => scope.admin || canRead(scope, name)).sort();
  // Settings that name no collection are the operator's to read.
  const localOnlyInvalid = scope.admin ? deps.localOnlyInvalid : [];
  const namedOnlyInvalid = scope.admin ? deps.namedOnlyInvalid : [];
  const namedUnknown = existing.ok ? namedOnly.filter((name) => !existing.names.includes(name)) : [];
  const list = models.ok ? models.list : [];
  const fullFollow = deps.follower?.status();
  const follow = fullFollow === undefined || scope.admin ? fullFollow : { ...fullFollow, follows: fullFollow.follows.filter((f) => canRead(scope, f.collection) && seesLayer(scope, f.layer)) };
  // A follow that is not connected and says why: connecting for the first time, or after a clean end, has no error to report yet.
  const unfollowed = (follow?.follows ?? []).filter((f) => (!f.connected && f.last_error !== undefined) || f.indexing_failing === true);
  // The local endpoint of a configured model matters to health only when every question is embedded there.
  const localNeeded = (deps.inference?.status().primary ?? "local") === "local";
  const embedding_models = list.map(({ m, described, local }) => ({
    ...(described.ok ? described : { name: m.name, ok: false, error: described.error }),
    // Only for a model with a configured identity: the local endpoint down does not make the model unhealthy while Workers AI embeds the questions.
    ...(local === undefined ? {} : { local_endpoint: local }),
    ...(m.queryPrompt === undefined ? {} : { query_prompt: m.queryPrompt }),
    ...(m.remoteOnly === undefined ? {} : { remote_only: m.remoteOnly }),
    remote: Object.fromEntries(Object.entries(m.remote).map(([provider, r]) => [provider, r.model])),
  }));
  const dimension = database.ok ? database.dimension : undefined;
  // The providers that something here is served by alone: they must be configured, as there is no local endpoint to use instead.
  const needed = new Set([...list.flatMap(({ m }) => (m.remoteOnly === undefined ? [] : [m.remoteOnly])), ...(deps.hostedRerank === undefined ? [] : [deps.hostedRerank.provider])]);
  const unconfigured = providers.filter(({ name, missing }) => (needed as ReadonlySet<string>).has(name) && missing.length > 0);
  const problems = [
    ...(database.ok ? [] : [`database: ${database.error}`]),
    ...(database.ok && database.vector === undefined ? ["database: the vector extension is not installed in this database"] : []),
    ...(models.ok ? [] : [`embed: ${models.error}`]),
    ...list.flatMap(({ m, described }) => (described.ok ? [] : [`embed (${m.name}): ${described.error}`])),
    ...list.flatMap(({ m, local }) =>
      local === undefined || local.ok
        ? []
        : [`embed (${m.name}): the local endpoint is not usable (${local.error}); the model is described by RAG_EMBED_IDENTITY and RAG_EMBED_DIMENSION, ${localNeeded ? "and RAG_QUERY_PROVIDER=local needs it for every question" : "and questions are embedded at Workers AI meanwhile"}`],
    ),
    ...list.flatMap(({ m, described }) =>
      described.ok && dimension !== undefined && described.dimension !== dimension
        ? [`the tables hold ${dimension}-dimension vectors, the ${m.name} model makes ${described.dimension}: it cannot have collections in this database`]
        : [],
    ),
    ...(rerank.ok ? [] : [`rerank: ${rerank.error}`]),
    ...unfollowed.map((f) => `follow (${f.layer}${f.prefix === "" ? "" : `:${f.prefix}`} into ${f.collection}): ${f.connected ? "indexing is failing" : "not connected to the notes server"}: ${f.last_error ?? ""}`),
    ...(follow?.follows ?? []).flatMap((f) =>
      f.source_root_ignored === undefined ? [] : [`follow (${f.layer}${f.prefix === "" ? "" : `:${f.prefix}`} into ${f.collection}): source_root is no longer used (a note is stored as notes:<layer>/<path>); remove it from RAG_FOLLOW_FILE`],
    ),
    ...(sources?.problems ?? []),
    ...(verification.ok ? [] : [`sources: ${verification.error}`]),
    ...migrationProblems,
    ...unconfigured.map(({ name, missing }) => `${name}: ${missing.join(", ")} not set, and it is the only provider here that embeds or reranks`),
    ...localOnlyInvalid.map((entry) => `RAG_LOCAL_ONLY_COLLECTIONS lists "${entry}", which is not a collection name (lowercase letters, digits, - and _): it protects nothing`),
    ...namedOnlyInvalid.map((entry) => `RAG_NAMED_ONLY_COLLECTIONS lists "${entry}", which is not a collection name (lowercase letters, digits, - and _): it matches nothing`),
    ...(database.ok && database.unindexed.length > 0
      ? [`collections without a vector index of their own, searched through the shared one: ${database.unindexed.join(", ")}; create_collection with each name builds it`]
      : []),
    ...Object.entries(tools)
      .filter(([, v]) => v.startsWith("missing"))
      .map(([name, v]) => `${name}: ${v}`),
  ];
  const ok = database.ok && database.vector !== undefined && models.ok && list.every((x) => x.described.ok && (x.local === undefined || x.local.ok || !localNeeded)) && rerank.ok && unfollowed.length === 0 && unconfigured.length === 0 && localOnlyInvalid.length === 0 && namedOnlyInvalid.length === 0;
  const first = embedding_models[0];
  return {
    ok,
    ...(problems.length === 0 ? {} : { problems }),
    // Whether RAG_RIGHTS_FILE gives each client its own rights.
    ...rightsReport(deps.rights, scope),
    database,
    // The default model, which create_collection uses when none is named.
    embed: first ?? { ok: false, error: models.ok ? "no embedding model" : models.error },
    embedding_models,
    rerank,
    extractors: tools,
    // What each remote provider would need, read from the settings: health never spends a provider's units.
    providers: Object.fromEntries(providers.map(({ name, missing }) => [name, { configured: missing.length === 0, ...(missing.length === 0 ? {} : { missing }) }])),
    ...(deps.inference === undefined ? {} : { query_inference: deps.inference.status() }),
    // Collections kept in step with a notes server: per follow, the connection, the cursor, the lag of the newest note indexed and the last full comparison.
    ...(follow === undefined ? {} : { follow }),
    // Each collection's kind of source and how recently its feeders confirmed its documents.
    ...(sources === undefined ? {} : { sources: sources.collections }),
    // What RAG_SOURCE_MIGRATION_FILE did at start, entry by entry.
    ...(migration === undefined ? {} : { source_migration: migration }),
    // Whose questions and passages stay on this machine even when a remote query provider is configured.
    local_only_collections: localOnly,
    ...(unknown.length === 0 ? {} : { local_only_unknown: unknown }),
    ...(localOnlyInvalid.length === 0 ? {} : { local_only_invalid: localOnlyInvalid }),
    // Which a search reads only when it names them.
    named_only_collections: namedOnly,
    ...(namedUnknown.length === 0 ? {} : { named_only_unknown: namedUnknown }),
    ...(namedOnlyInvalid.length === 0 ? {} : { named_only_invalid: namedOnlyInvalid }),
    roots: deps.sources.roots,
    language: deps.settings.language,
  };
};

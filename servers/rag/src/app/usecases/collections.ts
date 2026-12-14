import { configError, fail, inputError, notFound } from "../../domain/errors.js";
import { compareProbe, PROBE_TEXTS, type Provider, type ProbeResult, type RemoteProvider } from "../../domain/provider.js";
import { describeKind, sourceKindNamed } from "../../domain/sources/index.js";
import { parseRef, type Original, type SourceKind } from "../../domain/sources/kind.js";
import { adminRefusal, canWrite, noCollection, type Scope } from "../../domain/scope.js";
import { modelId } from "../configured.js";
import type { CollectionInfo, Deps, DocumentInfo, DocumentRow, EmbeddingModel, ProviderSetting, RemoteEmbedder } from "../ports.js";

export { COLLECTION_NAME } from "../../domain/names.js";
import { COLLECTION_NAME } from "../../domain/names.js";

/**
 * The model an endpoint serves and the length of its vectors: as the model reports it when it knows (a
 * hosted model's configuration does, and nothing is embedded), else learned by embedding one word.
 */
export const describeModel = async (model: EmbeddingModel): Promise<{ readonly name: string; readonly model: string; readonly dimension: number }> => {
  const info = await model.embedder.info();
  if (info.dimension !== undefined) return { name: model.name, model: modelId(info), dimension: info.dimension };
  const vectors = await model.embedder.embed(["dimension"]);
  const dimension = vectors[0]?.length ?? 0;
  if (dimension === 0) return fail({ kind: "model", endpoint: "embed", message: `the ${model.name} embed endpoint answered with an empty vector` });
  return { name: model.name, model: modelId(info), dimension };
};

/** A configured model by name; the default (the first) when none is named. */
export const modelNamed = (deps: Deps, name: string | undefined): EmbeddingModel => {
  const models = deps.models();
  if (name === undefined) return models[0] ?? fail(configError("no embedding model is configured", "RAG_EMBED_URL"));
  return models.find((m) => m.name === name) ?? fail(inputError(`no embedding model named "${name}": the server has ${models.map((m) => m.name).join(", ")} (health lists them)`));
};

/** What a collection made before kinds is told when a call needs its kind. */
export const LEGACY = "was made before collections had a source kind and is not migrated yet: RAG_SOURCE_MIGRATION_FILE gives it one at start, in place; until then it is searched, not written";

/** The kind of source a collection holds; refused for one made before kinds. */
export const kindOfCollection = (collection: Pick<CollectionInfo, "name" | "source_kind">): SourceKind =>
  sourceKindNamed(collection.source_kind) ??
  fail(inputError(collection.source_kind === null ? `collection "${collection.name}" ${LEGACY}` : `collection "${collection.name}" holds "${collection.source_kind}" documents, a kind this server does not know`));

/** Where a reader reads a document's original, from its reference and metadata; undefined when its kind has none or it has no reference yet. */
export const originalOf = (document: DocumentInfo): Original | undefined => {
  const kind = sourceKindNamed(document.source_kind);
  if (kind === undefined || document.ref === undefined) return undefined;
  const parsed = parseRef(kind, document.ref);
  return parsed.ok ? kind.original(parsed.parts, document.meta) : undefined;
};

/**
 * The prefixes a path prefix names: as given, and, for a path, the same under `file:`, which is how a file
 * collection now stores what it read from that path (a collection made before kinds stored the path itself).
 */
export const pathPrefixes = (prefix: string | undefined): readonly string[] | undefined =>
  prefix === undefined || prefix === "" ? undefined : prefix.startsWith("/") ? [prefix, `file:${prefix}`] : [prefix];

/**
 * A stored document by its source, or by the path a file collection read it from: `/srv/docs/a.md` finds
 * `file:/srv/docs/a.md`, so a caller that names files by their path still finds them.
 */
export const documentNamed = async (deps: Pick<Deps, "store">, scope: Scope, collection: string, source: string): Promise<DocumentRow | undefined> =>
  (await deps.store.document(scope, collection, source)) ?? (source.startsWith("/") ? deps.store.document(scope, collection, `file:${source}`) : undefined);

/** A collection as recorded, when the scope reads it (one it cannot read is told as missing); counting what it holds is list_collections' work, not every call's. */
export const findCollection = async (deps: Pick<Deps, "store">, scope: Scope, name: string): Promise<CollectionInfo> =>
  (await deps.store.collectionInfos(scope)).find((c) => c.name === name) ?? fail(noCollection(name));

/**
 * The configured model that embeds a collection's questions: the one whose
 * endpoint serves the model it was built with, revision included. A collection
 * can only be searched and grown with that model. When no endpoint serves it
 * and one did not answer, that failure is the error, as it may be the one.
 */
export const modelFor = async (deps: Deps, collection: CollectionInfo): Promise<EmbeddingModel> => {
  const models = deps.models();
  const infos = await Promise.allSettled(models.map((m) => m.embedder.info()));
  const at = infos.findIndex((r) => r.status === "fulfilled" && modelId(r.value) === collection.model);
  const found = models[at];
  if (found !== undefined) return found;
  const down = infos.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (down !== undefined) throw down.reason;
  const serving = infos.map((r, i) => `${models[i]?.name ?? ""}: ${r.status === "fulfilled" ? modelId(r.value) : "?"}`).join(", ");
  return fail({ kind: "mismatch", message: `collection "${collection.name}" was embedded with ${collection.model}; no embed endpoint serves it now (${serving})` });
};

/**
 * Where indexing embeds a collection's chunks: its model's local endpoint, or
 * that model at the remote provider the collection was probed with. A model
 * with no local endpoint (`remoteOnly`) embeds every collection at its
 * provider, whichever one the collection recorded: a collection recorded as
 * local was built by a local twin of the model, which is how it is found by
 * this one (the same model identity), and has no provider model to hold the
 * server to.
 */
export const remoteFor = (collection: CollectionInfo, model: EmbeddingModel): RemoteEmbedder | undefined => {
  const provider = collection.provider === "local" ? model.remoteOnly : collection.provider;
  if (provider === undefined) return undefined;
  const remote = model.remote[provider];
  if (remote === undefined)
    return fail(configError(`collection "${collection.name}" is embedded at ${collection.provider}, and the ${model.name} model has no ${collection.provider} counterpart configured`, "RAG_EMBED_MODELS"));
  if (collection.provider !== "local" && remote.model !== collection.provider_model)
    fail({
      kind: "mismatch",
      message: `collection "${collection.name}" is embedded at ${collection.provider} with ${collection.provider_model}; the server is set to ask it for ${remote.model}. create_collection with that provider probes the new model`,
    });
  return remote;
};

/** Refuses a remote provider that lacks a setting, naming it; health reports the same without calling the provider. */
const requireConfigured = async (deps: Deps, provider: RemoteProvider): Promise<void> => {
  const missing = await deps.providers[provider].missing();
  if (missing.length > 0) fail({ kind: "config", variable: missing[0] ?? "", message: `the ${provider} provider is not configured: ${missing.join(", ")} not set` });
};

/**
 * Proves a remote provider embeds as the model's local endpoint does: the
 * probe texts through both, and every pair at least MIN_PROBE_COSINE alike.
 * Refuses the provider otherwise, saying how far apart they were.
 */
export const probeProvider = async (deps: Deps, model: EmbeddingModel, provider: RemoteProvider, local: { readonly model: string }): Promise<ProbeResult> => {
  await requireConfigured(deps, provider);
  const remote = model.remote[provider] ?? fail(configError(`the ${model.name} model has no ${provider} counterpart configured (cloudflare_model in RAG_EMBED_MODELS)`, "RAG_EMBED_MODELS"));
  const [mine, theirs] = await Promise.all([model.embedder.embed(PROBE_TEXTS), remote.embed(PROBE_TEXTS)]);
  const probe = compareProbe(mine, theirs.vectors);
  if (!probe.agrees)
    return fail({
      kind: "mismatch",
      message: `${provider}'s ${remote.model} does not embed as the local ${local.model}: probe cosine ${probe.min_cosine} (at least 0.999 needed), dimensions ${probe.dimensions.join(" and ")}; its vectors would not be found by questions embedded locally`,
    });
  return probe;
};

/**
 * Where a collection's chunks will be embedded: the local model, or a remote provider that passed the probe.
 * A model that only that provider serves has no local twin to probe it against: its own configuration is
 * the identity, so it is recorded without a probe.
 */
const settingFor = async (deps: Deps, model: EmbeddingModel, provider: Provider, local: { readonly model: string }): Promise<ProviderSetting> => {
  if (provider === "local") return { provider: "local", provider_model: local.model };
  if (model.remoteOnly === provider) {
    await requireConfigured(deps, provider);
    return { provider, provider_model: model.remote[provider]?.model ?? "" };
  }
  return { provider, provider_model: model.remote[provider]?.model ?? "", provider_probe: await probeProvider(deps, model, provider, local) };
};

/** Every collection with the kind of source it holds, that kind's reference, versions and fields; one made before kinds says so. */
export const listCollections = async (deps: Deps, scope: Scope) => {
  const rows = await deps.store.collections(scope);
  return {
    count: rows.length,
    collections: rows.map((row) => {
      const kind = sourceKindNamed(row.source_kind);
      return { ...row, ...(kind === undefined ? { legacy: true } : { source: describeKind(kind) }) };
    }),
  };
};

/**
 * A local-only collection's text is never embedded at a remote provider:
 * refuses `provider` for such a collection, naming the setting, and does
 * nothing for any other collection or for the local provider.
 */
export const refuseRemoteForLocalOnly = (deps: Deps, name: string, provider: Provider): void => {
  if (provider === "local" || !deps.localOnly.has(name)) return;
  fail(
    inputError(
      `collection "${name}" is listed in RAG_LOCAL_ONLY_COLLECTIONS, so its text is never embedded at a remote provider (${provider}); use embedding_provider "local" (create_collection sets it for a new collection, and moves an existing one there without embedding what it holds again), or take the name out of RAG_LOCAL_ONLY_COLLECTIONS`,
    ),
  );
};

/** A single database snapshot for all copies; stored vectors and lexical text stay local. */
export const snapshotCollections = async (deps: Deps, scope: Scope, copies: readonly { readonly from: string; readonly name: string }[]) => {
  const names = copies.map((c) => c.name);
  if (new Set(names).size !== names.length || names.some((n) => !COLLECTION_NAME.test(n))) return fail(inputError("snapshot destinations must be distinct valid collection names"));
  const rows = await deps.store.collectionInfos(scope);
  for (const copy of copies) {
    if (!rows.some((r) => r.name === copy.from)) return fail(notFound("snapshot source collection does not exist"));
    // The copy has a name of its own, which RAG_LOCAL_ONLY_COLLECTIONS does not list: it would be searched remotely.
    if (deps.localOnly.has(copy.from)) return fail(inputError(`collection "${copy.from}" is listed in RAG_LOCAL_ONLY_COLLECTIONS, so it cannot be snapshotted: the copy would not be local-only`));
    if (rows.some((r) => r.name === copy.name)) return fail(inputError("snapshot destination already exists"));
  }
  await deps.store.snapshotCollections(scope, copies);
  return { snapshots: (await deps.store.collections(scope)).filter((c) => names.includes(c.name)) };
};

/**
 * Makes a collection with an embedding model (the default unless one is
 * named), or, for one that exists, checks its description and model, builds
 * its own vector index if it was made without one, and moves it to another
 * embedding provider when one is named. A remote provider is probed first and
 * refused unless it embeds as the model's local endpoint does, so chunks from
 * either provider sit in one index and one question finds both. A local-only collection (RAG_LOCAL_ONLY_COLLECTIONS) is refused
 * any remote provider, before the provider is probed.
 *
 * A model with no local endpoint (`remoteOnly`) needs no embedding call to
 * describe it, has no local twin to probe its provider against, and gives a
 * new collection its provider by default; "local" is refused for it, as there
 * is nothing local to embed with.
 */
export const createCollection = async (
  deps: Deps,
  scope: Scope,
  args: { readonly name: string; readonly sourceKind: string; readonly description?: string | undefined; readonly provider?: Provider | undefined; readonly embeddingModel?: string | undefined },
) => {
  if (!COLLECTION_NAME.test(args.name)) return fail(inputError(`"${args.name}" is not a collection name: lowercase letters, digits, - and _, at most 63, starting with a letter or digit`));
  const kind = sourceKindNamed(args.sourceKind) ?? fail(inputError(`"${args.sourceKind}" is not a source kind this server knows`));
  const existing = (await deps.store.collectionInfos(scope)).find((c) => c.name === args.name);
  // Only an administrator makes a collection or changes one. Any other client may call this for a collection it
  // writes, with the same definition, and is answered as an administrator would be by an existing one; a name it
  // cannot write, existing or not, is refused alike, so the refusal tells it nothing.
  if (!scope.admin && (existing === undefined || !canWrite(scope, existing.name))) return fail(adminRefusalOf(scope));
  if (existing?.snapshot) return fail(inputError("a snapshot is frozen; create a new collection to index or change providers"));
  if (existing !== undefined && existing.source_kind === null) return fail(inputError(`collection "${args.name}" ${LEGACY}`));
  if (existing !== undefined && existing.source_kind !== kind.name)
    return fail(inputError(`collection "${args.name}" holds ${existing.source_kind ?? ""} documents; a collection keeps its kind, so make another one for ${kind.name} documents`));
  if (existing !== undefined && args.description !== undefined && existing.description !== args.description)
    return fail(inputError(`collection "${args.name}" exists with another description ("${existing.description}"); drop it first or keep its description`));
  const wanted = args.provider ?? existing?.provider ?? "local";
  // Moving a collection to another provider is an administrator's change, as making one is.
  if (!scope.admin && existing !== undefined && wanted !== existing.provider) return fail(adminRefusalOf(scope));
  refuseRemoteForLocalOnly(deps, args.name, wanted);
  const embedding = existing !== undefined && args.embeddingModel === undefined ? await modelFor(deps, existing) : modelNamed(deps, args.embeddingModel);
  const model = await describeModel(embedding);
  if (existing !== undefined && existing.model !== model.model)
    return fail(inputError(`collection "${args.name}" was embedded with ${existing.model}, and ${embedding.name} serves ${model.model}: a collection keeps its model, so make another one for this model`));
  // A writer that makes sure its collection is there at start: the same definition is the no-op it always was, with nothing built or moved.
  if (!scope.admin && existing !== undefined) {
    const row = (await deps.store.collections(scope)).find((c) => c.name === args.name) ?? fail(noCollection(args.name));
    return { created: false, embedding_model: embedding.name, collection: row };
  }
  // A collection already recorded as local stays as it is; making or moving one there needs something local.
  if (embedding.remoteOnly !== undefined && args.provider === "local" && existing?.provider !== "local")
    return fail(configError(`the ${embedding.name} model has no local endpoint (RAG_EMBED_URL is not set): its chunks are embedded at ${embedding.remoteOnly}, so embedding_provider "local" is not possible`, "RAG_EMBED_URL"));
  const provider: Provider = existing === undefined && args.provider === undefined && embedding.remoteOnly !== undefined ? embedding.remoteOnly : wanted;
  await deps.store.ensureSchema(model.dimension);
  const switching = existing !== undefined && existing.provider !== provider;
  const setting = existing === undefined || switching ? await settingFor(deps, embedding, provider, model) : undefined;
  const created =
    existing === undefined && setting !== undefined
      ? await deps.store.createCollection(scope, { name: args.name, description: args.description ?? "", source_kind: kind.name, model: model.model, dimension: model.dimension, ...setting })
      : false;
  const indexed = existing === undefined ? false : await deps.store.ensureIndex(scope, args.name);
  if (switching && setting !== undefined) await deps.store.setProvider(scope, args.name, setting);
  const row = (await deps.store.collections(scope)).find((c) => c.name === args.name) ?? fail(noCollection(args.name));
  return {
    created,
    embedding_model: embedding.name,
    ...(switching ? { switched: { from: existing.provider, to: provider } } : {}),
    ...(indexed ? { vector_index: "built: the collection had none of its own" } : {}),
    collection: row,
  };
};

/** What create_collection tells a client that is not an administrator (only ever called for one). */
const adminRefusalOf = (scope: Scope) => adminRefusal(scope, "create_collection") ?? fail(inputError("an administrator is never refused"));

export const dropCollection = async (deps: Deps, scope: Scope, name: string) => {
  const removed = await deps.store.dropCollection(scope, name);
  if (removed === undefined) return fail(noCollection(name));
  return { dropped: name, ...removed };
};

/**
 * What the use cases need, stated as functions. infra/ satisfies them; nothing
 * in app/ or domain/ imports from infra/.
 */
import type { InputFiles } from "@foreverworks/mcp-kit";

import type { Chunk, Section } from "../domain/chunk.js";
import type { Kind } from "../domain/kinds.js";
import type { Meta } from "../domain/sources/kind.js";
import type { Rekeyed } from "../domain/sources/migration.js";
import type { DocumentFilter } from "../domain/sources/where.js";
import type { Provider, ProbeResult, RemoteProvider, Usage } from "../domain/provider.js";
import type { Compared } from "../domain/similar.js";
import type { Rights } from "../domain/rights.js";
import type { Scope } from "../domain/scope.js";

/**
 * What a model endpoint says it serves. `dimension` is the length of its vectors when the endpoint knows
 * it without being asked to embed something (a hosted model's configuration does); a local endpoint does
 * not say, and the dimension is learned by embedding one word.
 */
export type ModelInfo = { readonly model: string; readonly revision?: string | undefined; readonly dimension?: number | undefined };

export type Embedder = {
  /** `signal` cancels the request: how a caller puts a deadline on an endpoint that may not answer. */
  readonly info: (options?: { readonly signal?: AbortSignal | undefined }) => Promise<ModelInfo>;
  /**
   * One vector per text, in order; the endpoint's batch limit is the port's to respect. `prompt` names a
   * prompt the model's own configuration defines (text-embeddings-inference's prompt_name), put before each text.
   */
  readonly embed: (texts: readonly string[], options?: { readonly prompt?: string | undefined; readonly signal?: AbortSignal | undefined }) => Promise<readonly (readonly number[])[]>;
};

/**
 * An embedding service elsewhere serving the model a local endpoint serves,
 * used to index a collection set to it. A question is embedded by the query provider
 * (local by default; Cloudflare when RAG_QUERY_PROVIDER says so or no local endpoint exists).
 */
export type RemoteEmbedder = {
  readonly provider: RemoteProvider;
  /** The model as the provider names it. */
  readonly model: string;
  /** Texts per request. */
  readonly batch: number;
  /** Estimated input-token ceiling per request, when the provider has one. */
  readonly tokenBudget?: number | undefined;
  /** The settings it lacks (an empty token file counts as missing), without calling it: health reports them and spends nothing. */
  readonly missing: () => Promise<readonly string[]>;
  /** One vector per text, in order, and what the provider says the request cost. */
  readonly embed: (texts: readonly string[]) => Promise<{ readonly vectors: readonly (readonly number[])[]; readonly usage: Usage }>;
};

/**
 * An embedding model the server is configured with: its local endpoint, which
 * embeds every question for the collections it built, the prompt a question
 * gets, and the same model at each remote provider that serves it.
 *
 * A model with no local endpoint at all (`remoteOnly`) is served by a remote
 * provider alone: its `embedder` is that provider's own client, so every
 * embedding, of a chunk or of a question, goes there, there is nothing local to
 * compare it with or to fall back on, and a collection built by a local twin of
 * the model is searched and grown through it.
 */
export type EmbeddingModel = {
  /** The name a configuration gives it, which create_collection takes. */
  readonly name: string;
  readonly embedder: Embedder;
  /** The provider that serves this model with no local endpoint, when it has none. */
  readonly remoteOnly?: RemoteProvider | undefined;
  /** The prompt questions are embedded with (documents never get one), as the model's configuration names it. */
  readonly queryPrompt?: string | undefined;
  readonly remote: Readonly<Partial<Record<RemoteProvider, RemoteEmbedder>>>;
  /**
   * Set when the model's identity and dimension are configured (RAG_EMBED_IDENTITY, RAG_EMBED_DIMENSION)
   * instead of asked of its local endpoint: what that endpoint itself says it serves, which health reports
   * without making the model depend on it.
   */
  readonly localInfo?: ((options?: { readonly signal?: AbortSignal | undefined }) => Promise<ModelInfo>) | undefined;
};

export type Reranker = {
  readonly info: () => Promise<ModelInfo>;
  /** A relevance score per text, best first, each naming the text's index in the input. */
  readonly rerank: (query: string, texts: readonly string[]) => Promise<readonly { readonly index: number; readonly score: number }[]>;
};

export type RemoteReranker = {
  readonly model: string;
  readonly rerank: (query: string, texts: readonly string[]) => Promise<{ readonly scores: readonly { readonly index: number; readonly score: number }[]; readonly usage: Usage }>;
};

/** Safe operational metadata only. Never include an API's error message, input text or credentials. */
export type InferenceTrace = {
  readonly stage: "embed" | "rerank";
  readonly provider: Provider;
  readonly model: string;
  readonly elapsed_ms: number;
  readonly fallback?: { readonly reason: string; readonly status?: number } | undefined;
  readonly usage?: Usage | undefined;
};

export type QueryInference = {
  readonly embed: (model: EmbeddingModel, texts: readonly string[], dimension: number) => Promise<{ readonly vectors: readonly (readonly number[])[]; readonly trace: InferenceTrace }>;
  readonly rerank: (query: string, texts: readonly string[]) => Promise<{ readonly scores: readonly { readonly index: number; readonly score: number }[]; readonly trace: InferenceTrace }>;
  readonly status: () => { readonly primary: "local" | "cloudflare"; readonly [key: string]: unknown };
};

export type Extracted = {
  readonly sections: readonly Section[];
  /** Pages in the file (PDF), when known. */
  readonly pages?: number | undefined;
  /** Pages read by OCR rather than from the file's own text. */
  readonly ocrPages?: number | undefined;
  readonly warnings: readonly string[];
  /** False when OCR failed or ran out of time: the file is read again on the next run instead of passed over. */
  readonly complete: boolean;
};

export type ExtractOptions = { readonly language: string; readonly ocr: boolean };

export type Extractor = {
  readonly extract: (file: { readonly name: string; readonly bytes: Buffer; readonly kind: Kind }, options: ExtractOptions) => Promise<Extracted>;
  /** Each external tool and its version, or what went wrong finding it. */
  readonly tools: () => Promise<Readonly<Record<string, string>>>;
};

/** The files a path names: one file, or the regular files of a folder in name order that this server reads. */
export type Listing = {
  readonly files: readonly string[];
  /** Regular files passed over because this server does not read their format. */
  readonly unreadable: number;
  /** Symbolic links met on the way, never followed. */
  readonly links: number;
  /** The walk stopped at its limit: more files exist, and the listing is not the whole folder. */
  readonly truncated: boolean;
  /** Whether the path was a folder (a prune is only meaningful then). */
  readonly folder: boolean;
  /** The path as resolved: absolute, inside a root. */
  readonly path: string;
};

export type Sources = {
  /** Reads one file byte for byte, inside a root, with its sha256. */
  readonly read: InputFiles;
  readonly list: (path: string, options: { readonly recursive: boolean; readonly limit: number; readonly readable: (name: string) => boolean }) => Promise<Listing>;
  /**
   * Where a path given to a tool points, without reading it: made absolute (a relative path from the first root,
   * as read and list take it) and normalised, and the real path it resolves to now when it exists.
   */
  readonly locate: (path: string) => Promise<{ readonly path: string; readonly real?: string | undefined }>;
  readonly roots: readonly string[];
};

/** A collection as recorded, without counting what it holds. */
export type CollectionInfo = {
  /** A frozen copy, excluded from searches that do not name collections explicitly. */
  readonly snapshot?: true;
  readonly name: string;
  readonly description: string;
  /** The kind of source it holds (domain/sources); null for a collection made before kinds, until it is migrated. */
  readonly source_kind: string | null;
  /** The model that embedded it, as its local endpoint names it (model@revision), and its dimension: every question is embedded with it. */
  readonly model: string;
  readonly dimension: number;
  readonly created: string;
  /** Where its chunks are embedded, and that provider's name for the model (the local one's, for local). */
  readonly provider: Provider;
  readonly provider_model: string;
  /** The probe that let it use a remote provider. */
  readonly provider_probe?: ProbeResult | undefined;
  /** What indexing it has cost at remote providers, as they reported it. */
  readonly spent_tokens: number;
  readonly spent_neurons: number;
};

/** Where a collection's chunks are embedded, as create_collection records it. */
export type ProviderSetting = { readonly provider: Provider; readonly provider_model: string; readonly provider_probe?: ProbeResult | undefined };

export type CollectionRow = CollectionInfo & { readonly documents: number; readonly chunks: number };

/** What a document is, beside its text: its kind's description of it (domain/sources/document.ts). */
export type DocumentInfo = {
  readonly source_kind?: string | undefined;
  readonly ref?: string | undefined;
  /** Absent for a document migrated from before kinds until its feeder describes it. */
  readonly version?: string | undefined;
  readonly meta: Meta;
  readonly valid_from?: string | undefined;
  readonly valid_to?: string | undefined;
};

export type DocumentRow = DocumentInfo & {
  /** The document's key: its reference, or `<ref>@<version>` for a kind with intervals (a path or name, before kinds). */
  readonly source: string;
  readonly sha256: string;
  readonly size: number;
  readonly kind: string;
  readonly pages: number | undefined;
  /** How the text was read (extraction.ts): a file is passed over only when this and its sha256 are unchanged. */
  readonly extraction: string;
  readonly chunks: number;
  readonly indexed: string;
  /** When a feeder last confirmed it against its source; absent when none has since it was migrated. */
  readonly verified?: string | undefined;
  /** The file it was read from, when index_path read it: what prune and remove_source match. */
  readonly origin?: string | undefined;
};

export type DocumentToStore = Omit<DocumentRow, "chunks" | "indexed" | "verified" | "source_kind" | "ref" | "version"> & {
  readonly source_kind: string;
  readonly ref: string;
  readonly version: string;
};

/** A stored document's description, written anew when only it changed: the text and its chunks stay. */
export type DescriptionToStore = Pick<DocumentToStore, "source_kind" | "ref" | "version" | "meta" | "valid_from" | "valid_to" | "origin">;

/** What migrating a legacy collection did, or why it did nothing. */
export type MigrationOutcome =
  | { readonly status: "migrated"; readonly documents: number; readonly chunks: number }
  | { readonly status: "already"; readonly source_kind: string }
  | { readonly status: "missing" }
  | { readonly status: "refused"; readonly error: string; readonly unmapped?: number };

/** A collection's documents as feeders have confirmed them, for health. */
export type Verification = {
  readonly name: string;
  /** A frozen copy: nothing confirms it again, and health does not expect anything to. */
  readonly snapshot?: true;
  readonly source_kind: string | null;
  readonly documents: number;
  /** Documents in force (an interval kind's past versions aside) that no feeder has confirmed since they were migrated. */
  readonly never_verified: number;
  /** The oldest confirmation among the documents in force that have one. */
  readonly oldest_verified?: string | undefined;
};

/**
 * What a save did, or, when chunks it was told to keep were gone by the time
 * it held the document's lock (another call removed or re-indexed it
 * meanwhile), which ones: nothing was written, and they need embedding.
 */
export type SaveResult =
  | { readonly saved: true; readonly added: number; readonly kept: number; readonly removed: number }
  | { readonly saved: false; readonly missing: readonly string[] };

export type StoredChunk = Chunk & { readonly collection: string; readonly source: string };

/** A chunk with what its document is, as search shows it. */
export type ChunkWithDocument = StoredChunk & { readonly document: DocumentInfo };

/** A chunk to write: its embedding only when it is new, an existing one keeps the one it has. */
export type ChunkToStore = Chunk & { readonly embedding?: readonly number[] | undefined };

export type Hit = { readonly collection: string; readonly id: string; readonly value: number };

/**
 * What a search reads: some collections, the sources starting with one of the prefixes when there are any, and
 * the documents a filter lets through when there is one. Without a filter the store reads chunks alone.
 */
export type SearchScope = { readonly collections: readonly string[]; readonly sourcePrefixes?: readonly string[] | undefined; readonly filter?: DocumentFilter | undefined };

/** Which document to compare with the others of its collection, and how widely to look for them. */
export type SimilarScope = {
  readonly collection: string;
  readonly source: string;
  /** How many nearest chunks each compared chunk of the source contributes when the candidate documents are found. */
  readonly candidates: number;
  /** The most chunks of any one document that are compared (domain/similar.ts, SAMPLE_CHUNKS). */
  readonly sample: number;
};

/** The source's size as compared, and every candidate document scored against it, unordered. */
export type SimilarFound = {
  /** The source's chunks. */
  readonly chunks: number;
  /** How many of them were compared: at most `sample`. */
  readonly compared: number;
  readonly documents: readonly Compared[];
};

export type StoreStatus = {
  readonly vector: string | undefined;
  readonly unaccent: string | undefined;
  /** The embedding dimension the tables were made for, when they exist. */
  readonly dimension: number | undefined;
  readonly collections: number;
  /** Collections searched without a vector index of their own (made before collections had one): create_collection builds it. */
  readonly unindexed: readonly string[];
};

/** A document as export_collection writes it: its row and every chunk with its stored embedding, in reading order. */
export type ExportedDocument = DocumentRow & {
  readonly chunkRows: readonly { readonly ordinal: number; readonly location: string; readonly body: string; readonly embedding: readonly number[] }[];
};

/**
 * The index. Every method that reads or writes a collection's documents or chunks takes the caller's scope
 * first (domain/scope.ts), and the store applies it in its own queries: a collection the scope cannot read is
 * not there, a document of a partition it does not see is not there, and a write it may not make is refused
 * (not_found for a collection it cannot read, forbidden for one it reads). The use cases pass the scope and
 * decide nothing about access. `status`, `ensureSchema` and the follow cursors read no collection's data.
 */
export type Store = {
  /** Atomically copies collections, documents and stored vectors, without re-embedding. Refuses existing destinations. An administrator's. */
  readonly snapshotCollections: (scope: Scope, copies: readonly { readonly from: string; readonly name: string }[]) => Promise<void>;
  readonly status: () => Promise<StoreStatus>;
  /** Creates the extensions it may and the tables, for vectors of this dimension; a no-op when they exist. */
  readonly ensureSchema: (dimension: number) => Promise<void>;
  /** The collections the scope reads, each counting only the documents and chunks the scope sees. */
  readonly collections: (scope: Scope) => Promise<readonly CollectionRow[]>;
  /** The collections the scope reads, as recorded, without the counts: what a call checks before it works on one. */
  readonly collectionInfos: (scope: Scope) => Promise<readonly CollectionInfo[]>;
  /** Records a collection and makes its own (empty) vector index; false when one by that name exists. An administrator's. */
  readonly createCollection: (scope: Scope, row: { readonly name: string; readonly description: string; readonly source_kind: string; readonly model: string; readonly dimension: number } & ProviderSetting) => Promise<boolean>;
  /**
   * Builds the vector index of a collection made before each had its own, which takes minutes for a large
   * one, and then drops the index all collections shared once none relies on it. Whether it built one. An administrator's.
   */
  readonly ensureIndex: (scope: Scope, name: string) => Promise<boolean>;
  /** Sets where an existing collection's chunks are embedded; false when there is no such collection. An administrator's. */
  readonly setProvider: (scope: Scope, name: string, setting: ProviderSetting) => Promise<boolean>;
  /** Adds what a remote provider reported for indexing into the collection; needs write on it. */
  readonly addSpent: (scope: Scope, name: string, usage: Usage) => Promise<void>;
  /** Removes the collection and everything indexed in it; how many documents and chunks went. An administrator's. */
  readonly dropCollection: (scope: Scope, name: string) => Promise<{ readonly documents: number; readonly chunks: number } | undefined>;
  readonly document: (scope: Scope, collection: string, source: string) => Promise<DocumentRow | undefined>;
  readonly chunkIds: (scope: Scope, collection: string, source: string) => Promise<ReadonlySet<string>>;
  /**
   * Writes a document and its chunks in one transaction under the document's lock: chunks it no longer has are
   * removed, and it counts as confirmed now. A version with an interval that overlaps another stored version
   * of its reference is refused, and so is a document of a partition the scope does not see.
   */
  readonly saveDocument: (scope: Scope, collection: string, document: DocumentToStore, chunks: readonly ChunkToStore[]) => Promise<SaveResult>;
  /** Writes a stored document's description anew and confirms it, its text and chunks unchanged; false when it is not stored. */
  readonly describeDocument: (scope: Scope, collection: string, source: string, description: DescriptionToStore) => Promise<boolean>;
  /** Records that feeders confirmed these documents unchanged now. */
  readonly verifyDocuments: (scope: Scope, collection: string, sources: readonly string[]) => Promise<void>;
  /**
   * Gives a document migrated from before kinds, stored under its bare reference with no version, the key of a
   * version of that reference, its chunk ids made again for that key and its embeddings kept: so the first
   * version a feeder writes reuses what was there. Whether there was one.
   */
  readonly adoptUnversioned: (scope: Scope, collection: string, ref: string, key: string) => Promise<boolean>;
  /**
   * Gives a collection made before kinds its kind, in one transaction: every source renamed as `rekey` says,
   * each chunk id made again with `chunkId` for its new key, the embeddings kept. Refused, changing nothing,
   * when `rekey` cannot name a source or two sources get one name. Once no collection is left without a kind,
   * the kind and reference columns become required. An administrator's.
   */
  readonly migrateCollection: (
    scope: Scope,
    name: string,
    sourceKind: string,
    rekey: (source: string) => { readonly ok: true; readonly value: Rekeyed } | { readonly ok: false; readonly error: string },
  ) => Promise<MigrationOutcome>;
  /** Per collection the scope reads, what feeders have confirmed of the documents it sees. */
  readonly verification: (scope: Scope) => Promise<readonly Verification[]>;
  /** Removes the documents read from the path or from under it as a folder (or, before kinds, stored under it); how many went. */
  readonly removeSources: (scope: Scope, collection: string, path: string) => Promise<number>;
  /** Removes exactly these sources, nothing under them; how many documents went. */
  readonly removeDocuments: (scope: Scope, collection: string, sources: readonly string[]) => Promise<number>;
  /**
   * Removes the sources in a folder that are not among `present`: every level
   * below it, or only its own files when not recursive. Paths with a part that
   * starts with a dot are left alone, since a folder walk never lists them.
   */
  readonly prune: (scope: Scope, collection: string, folder: string, options: { readonly present: ReadonlySet<string>; readonly recursive: boolean }) => Promise<number>;
  readonly documents: (
    scope: Scope,
    collection: string,
    options: { readonly prefixes?: readonly string[] | undefined; readonly filter?: DocumentFilter | undefined; readonly limit: number; readonly offset: number },
  ) => Promise<{ readonly total: number; readonly rows: readonly DocumentRow[] }>;
  /** What these documents of a collection are; a source not stored (or not seen) is left out. */
  readonly documentInfos: (scope: Scope, collection: string, sources: readonly string[]) => Promise<ReadonlyMap<string, DocumentInfo>>;
  /**
   * A page of a collection's documents in key order, after the key `after`, each with every chunk and its stored
   * embedding: what export_collection writes.
   */
  readonly exportDocuments: (
    scope: Scope,
    collection: string,
    options: { readonly prefixes?: readonly string[] | undefined; readonly after?: string | undefined; readonly limit: number },
  ) => Promise<readonly ExportedDocument[]>;
  /** The last change a followed feed sent that was handled (app/follow), kept per feed address and layer; undefined when there is none. Makes its own table. */
  readonly followCursor: (feed: string, layer: string) => Promise<number | undefined>;
  /** Keeps a feed's cursor; one that is not past the kept one changes nothing, so a late write never moves it back. */
  readonly saveFollowCursor: (feed: string, layer: string, cursor: number) => Promise<void>;
  /** Forgets a feed's cursor, for a feed that no longer holds the events it points at. */
  readonly clearFollowCursor: (feed: string, layer: string) => Promise<void>;
  /** Nearest by cosine, over collections embedded by one model; value is the cosine similarity. */
  readonly nearest: (scope: Scope, search: SearchScope, embedding: readonly number[], limit: number) => Promise<readonly Hit[]>;
  /**
   * The documents of the collection that hold one of the nearest chunks (outside the source) of any compared
   * chunk of the source, each scored exactly against it (domain/similar.ts). Nothing is dropped or ordered
   * here; the use case ranks them. Only what the scope sees is a candidate.
   */
  readonly similar: (scope: Scope, search: SimilarScope) => Promise<SimilarFound>;
  /** Full-text matches of any word of the query; value is the rank. */
  readonly matching: (scope: Scope, search: SearchScope, query: string, limit: number) => Promise<readonly Hit[]>;
  readonly chunks: (scope: Scope, keys: readonly { readonly collection: string; readonly id: string }[]) => Promise<readonly ChunkWithDocument[]>;
  /** The chunks of one document from ordinal `from` to `to` inclusive, in order. */
  readonly range: (scope: Scope, collection: string, source: string, from: number, to: number) => Promise<readonly StoredChunk[]>;
};

export type Settings = {
  /** The OCR language(s) when a call names none, as tesseract's codes (`eng`, `ron`, `ron+eng`). */
  readonly language: string;
  readonly embedBatch: number;
  /** Passages per rerank request: text-embeddings-inference refuses more than its --max-client-batch-size (32 by default). */
  readonly rerankBatch: number;
  /** Files indexed at once for a collection embedded at a remote provider (the local endpoint takes one at a time). */
  readonly remoteConcurrency: number;
};

/** What health says of a collection kept in step with a notes server: one entry per follow. */
export type FollowStatus = {
  readonly url: string;
  readonly reconcile_minutes: number;
  readonly follows: readonly {
    readonly layer: string;
    readonly prefix: string;
    readonly recursive: boolean;
    readonly collection: string;
    /** The source_root the configuration still names, which nothing uses: a note's source is notes:<layer>/<path>. */
    readonly source_root_ignored?: string;
    /** Whether the layer's change feed is open now. */
    readonly connected: boolean;
    /** The last change handled, which a restart resumes after; absent before the first. */
    readonly cursor?: number;
    /** When the newest change received was made, by the notes server's clock. */
    readonly last_event_at?: string;
    /** The newest note indexed from a change, and how long after the change it was (this server's clock less the notes server's). */
    readonly last_indexed?: { readonly source: string; readonly at: string; readonly lag_ms: number };
    readonly last_reconcile?: {
      readonly at: string;
      readonly notes: number;
      readonly indexed: number;
      readonly unchanged: number;
      readonly removed: number;
      readonly failed: number;
      readonly refused_removal?: string;
      /** Set when the comparison gave up after a run of failures, with what it did not try. */
      readonly stopped_early?: string;
      readonly error?: string;
    };
    /** Set when notes keep failing to index: several in a row, or one for minutes. */
    readonly indexing_failing?: true;
    readonly last_error?: string;
  }[];
};

/** The part of the server that follows a notes server's feed (app/follow): started once it is serving, stopped at shutdown. */
export type Follower = {
  readonly start: () => void;
  /** Ends the connections and waits for the work in hand, so a change is never half indexed. */
  readonly stop: () => Promise<void>;
  readonly status: () => FollowStatus;
};

/** What the source migration plan (RAG_SOURCE_MIGRATION_FILE) did at start, per entry, for health. */
export type MigrationStatus = {
  readonly file: string;
  /** Until every entry has been tried. */
  readonly running: boolean;
  readonly entries: readonly ({ readonly collection: string; readonly source_kind: string; readonly rule: string } & (
    | { readonly status: "pending" }
    | { readonly status: "migrated"; readonly documents: number; readonly chunks: number; readonly at: string }
    | { readonly status: "already"; readonly at: string }
    | { readonly status: "missing"; readonly at: string }
    | { readonly status: "failed"; readonly error: string; readonly at: string; readonly retry_at?: string }
  ))[];
};

/** The part of the server that applies the source migration plan (app/migration.ts): run once it is serving, before the follower starts. */
export type SourceMigration = {
  /** Tries every entry once; an entry the database failed is tried again later, in the background. */
  readonly run: () => Promise<void>;
  readonly stop: () => void;
  readonly status: () => MigrationStatus;
};

/** Where export_collection writes its files (RAG_OUTBOX_DIR): the file streamed in whole, then reported by path, sha256 and size and linked in the call's result. */
export type Outbox = {
  readonly save: (name: string, lines: AsyncIterable<string | Uint8Array>) => Promise<{ readonly path: string; readonly sha256: string; readonly size: number }>;
};

/** Runs write work at most RAG_WRITE_CONCURRENCY at a time, server-wide, the rest waiting in turn; reads never pass through it. */
export type WriteSlots = <T>(work: () => Promise<T>) => Promise<T>;

export type Deps = {
  /** The scope of a client by its name (RAG_RIGHTS_FILE; every right for everyone without one). */
  readonly scopeOf: (client: string) => Scope;
  /** The rights file as read, for health; undefined when RAG_RIGHTS_FILE is unset. */
  readonly rights?: Rights | undefined;
  readonly writeSlots: WriteSlots;
  readonly outbox: Outbox;
  /** Present only when RAG_SOURCE_MIGRATION_FILE names a plan. */
  readonly migration?: SourceMigration | undefined;
  /** Present only when RAG_FOLLOW_FILE names a configuration. */
  readonly follower?: Follower | undefined;
  readonly inference?: QueryInference | undefined;
  /** A per-call remote deadline, without changing the primary provider or future calls. */
  readonly inferenceForOptions?: ((options: { readonly timeoutMs?: number | undefined; readonly rerankModel?: string | undefined }) => QueryInference) | undefined;
  /**
   * Collections whose questions and passages never leave the machine
   * (RAG_LOCAL_ONLY_COLLECTIONS): searches that include one run local query
   * inference whatever `inference` is, and none is embedded at a remote provider.
   */
  readonly localOnly: ReadonlySet<string>;
  /** Entries of RAG_LOCAL_ONLY_COLLECTIONS that are not collection names, as written: they protect nothing, and health says so. */
  readonly localOnlyInvalid: readonly string[];
  /**
   * Collections a search reads only when it names them (RAG_NAMED_ONLY_COLLECTIONS),
   * like snapshots and local-only collections: a large or specialised corpus that would
   * crowd a broad question's results. Nothing else about them changes.
   */
  readonly namedOnly: ReadonlySet<string>;
  /** Entries of RAG_NAMED_ONLY_COLLECTIONS that are not collection names, as written: they match nothing, and health says so. */
  readonly namedOnlyInvalid: readonly string[];
  readonly store: Store;
  /** Every embedding model configured, the default first; a configuration error when there is none or it cannot be read. */
  readonly models: () => readonly EmbeddingModel[];
  /** What each remote provider lacks to be called, from the settings every model there shares. */
  readonly providers: Readonly<Record<RemoteProvider, { readonly missing: () => Promise<readonly string[]> }>>;
  readonly reranker: Reranker;
  /**
   * The relevance model that reranks when no local rerank endpoint is configured: at a remote provider alone,
   * with nothing to fall back on. health describes it from this, without calling it.
   */
  readonly hostedRerank?: { readonly provider: RemoteProvider; readonly model: string } | undefined;
  readonly extractor: Extractor;
  readonly sources: Sources;
  readonly settings: Settings;
  readonly now: () => Date;
};

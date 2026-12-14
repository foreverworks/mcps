import { requestContext, type McpServer } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Deps } from "../app/ports.js";
import { writeGate, type WriteRequest } from "../app/usecases/access.js";
import { createCollection, dropCollection, listCollections, snapshotCollections } from "../app/usecases/collections.js";
import { checkHealth } from "../app/usecases/health.js";
import { indexPath, listSources, removeSource } from "../app/usecases/indexing.js";
import { importChunks, MIN_PREFIX_CHARS } from "../app/usecases/importing.js";
import { expand, readDocument, search } from "../app/usecases/search.js";
import { similar } from "../app/usecases/similar.js";
import { exportCollection, importCollection } from "../app/usecases/transfer.js";
import { SUPPORTED_EXTENSIONS } from "../domain/kinds.js";
import type { Scope } from "../domain/scope.js";
import { CLOUDFLARE_RERANK_MODELS, MIN_PROBE_COSINE, PROVIDERS } from "../domain/provider.js";
import { MAX_IMPORT_DOCUMENTS, NORM_RANGE } from "../domain/importChunks.js";
import { SAMPLE_CHUNKS } from "../domain/similar.js";
import { asDate } from "../domain/sources/document.js";
import { SOURCE_KIND_NAMES, SOURCE_KINDS } from "../domain/sources/index.js";
import { handled } from "./envelope.js";
import { fileArg, fileSourceOf } from "./fileArg.js";

const collection = z.string().trim().min(1).max(63).describe("A collection's name, as list_collections shows it.");

/** The kinds, each with its reference's form, as the tool descriptions list them. */
const KINDS = SOURCE_KINDS.map((k) => `${k.name} (${k.reference})`).join(", ");

const where = z
  .record(z.string(), z.unknown())
  .optional()
  .describe(
    'Only documents whose metadata meet every condition: {"<field>": value} for equality, {"<field>": {"in": [values]}}, {"<field>": {"gte": x, "lt": y}} ' +
      '(also gt and lte) for int, date and datetime fields, {"<field>": {"contains": text}} for list fields. Each field must be declared by the kind of ' +
      "every collection read (list_collections shows the fields); dates are YYYY-MM-DD, instants ISO 8601 with their zone, and a plain YYYY-MM-DD for an instant field means that day's start in UTC (lt \"2026-12-02\" is before that day).",
  );

const asOf = z
  .string()
  .trim()
  .refine((d) => asDate(d) !== undefined, "a day as YYYY-MM-DD")
  .optional()
  .describe("For collections whose kind keeps versions in intervals (legislatie): read the version in force on this day, YYYY-MM-DD. Default: today. Other kinds ignore it.");

/** What a search without enough `also` phrasings is told: what to send, with an example to copy the shape of. */
export const ALSO_HOW =
  "search needs `also`: two to four other phrasings of the question, written before searching (three is best). Send a keyword " +
  "version and rewordings in the words the documents use, never a guess at the answer. Example: " +
  '{"query": "Who pays to fix the roof?", "also": ["roof repairs landlord tenant cost", "Which party bears the cost of major ' +
  'repairs to the building?", "obligation to carry out structural repairs of the leased property"]}';

/** The whole tool surface. */
export const registerAll = (server: McpServer, deps: Deps): void => {
  // The calling client's scope, from the name its token has (RAG_RIGHTS_FILE): every call reads it afresh.
  const scope = () => deps.scopeOf(requestContext.getStore()?.client ?? "stdio");
  // Writes take turns server-wide (RAG_WRITE_CONCURRENCY); reads never wait on them. A write the caller's rights
  // refuse is refused before it takes a turn, so it never waits in the queue or holds a slot.
  const writing = async <T>(request: WriteRequest, work: (scope: Scope) => Promise<T>): Promise<T> => {
    const caller = scope();
    await writeGate(deps, caller, request);
    return deps.writeSlots(() => work(caller));
  };
  const roots = deps.sources.roots.length === 0 ? "no folder is configured yet (health says so)" : `under ${deps.sources.roots.join(" or ")}`;

  server.registerTool(
    "health",
    {
      title: "Health",
      description:
        "Whether search and indexing can work: the database (its vector and unaccent extensions, the tables and their vector dimension, how many " +
        "collections, and any without a vector index of its own), each embedding model by name with its endpoint's model, revision and dimension, " +
        "the prompt its questions get and its counterpart at each remote provider (the first is the default), the rerank endpoint (model), and the " +
        "text extractors found on PATH (pdftotext, ocrmypdf, tesseract with its languages, pandoc), plus the folders it may index from, the " +
        "local-only collections (searched and indexed on this machine only), and whether each remote embedding provider is configured " +
        "(read from the settings, without calling it). When the server follows a notes server, `follow` says per follow whether its feed is connected, the cursor, " +
        "when the newest change was made, the newest note indexed with its lag in ms, and the last full comparison. `sources` gives each collection's kind of " +
        "source, its documents no feeder has confirmed since a migration and the oldest confirmation (a problem when older than the kind allows); a collection " +
        "with no kind is a problem; `source_migration` says what RAG_SOURCE_MIGRATION_FILE did at start. `rights` says whether each client has rights of its own " +
        "(on) or every client may do everything (off). Collections, counts and follows are only those this client may read. With rights on, a client that is not an " +
        "administrator gets whether each part works and its problems in plain words, without the server's folders, addresses, models, provider settings or error texts. Run this before concluding the server is broken.",
      inputSchema: {},
    },
    handled(() => checkHealth(deps, scope())),
  );

  server.registerTool(
    "list_collections",
    {
      title: "List collections",
      description:
        "Every collection with its description, its source_kind and that kind's reference form, versions and metadata fields (what search's where " +
        "can filter), the embedding model it was built with, where its chunks are embedded (provider and that provider's " +
        "model), what a remote provider has cost it (tokens, neurons), and how many documents and chunks it holds. A collection made before kinds shows legacy. " +
        "Only the collections this client may read are listed, and only what it may see in them is counted.",
      inputSchema: {},
    },
    handled(() => listCollections(deps, scope())),
  );

  server.registerTool(
    "create_collection",
    {
      title: "Create a collection",
      description:
        `Make a named collection of one kind of source (source_kind: ${KINDS}), to index documents into, embedded by one of the server's embedding models (embedding_model, the default unless ` +
        "named); it records that model's revision and dimension, and only that model can search or grow it later. Creating one that exists with " +
        "the same description is a no-op, except that a collection made before each had a vector index of its own gets it built (minutes for a " +
        "large one; search and indexing go on meanwhile). The first collection also creates the tables. " +
        "embedding_provider says where its chunks are embedded when indexed: local (the server's own embed endpoint, the default) or a remote " +
        `service running the same model, which is faster for a large corpus and sends the documents' text there. A remote provider is accepted only after it ` +
        `embeds probe texts as the local endpoint does (cosine at least ${MIN_PROBE_COSINE}). Naming another ` +
        "provider for an existing collection moves it there, with the same probe; chunks already embedded stay, as both providers' vectors are alike. " +
        "A server with no local embed endpoint embeds everything at the remote service: there it is the default for a new collection, and recorded without a probe, as nothing local exists to compare it with. " +
        "Only an administrator of the server may create a collection or change one; a client that may write an existing collection may call this with the same kind, " +
        "model and provider (a producer making sure its collection is there at start), and is answered as for an administrator, with nothing built or moved.",
      inputSchema: {
        name: z.string().trim().describe("Lowercase letters, digits, - and _, at most 63 characters."),
        source_kind: z
          .enum(SOURCE_KIND_NAMES)
          .describe(
            "The kind of source it holds, which decides each document's reference, version and metadata: file for files index_path reads from a folder, " +
              "the others for documents that describe themselves (a markdown file's rag frontmatter for index_path, each line for import_chunks). A collection keeps its kind.",
          ),
        description: z.string().max(500).optional().describe("What the collection holds, for whoever lists it later."),
        embedding_model: z
          .string()
          .trim()
          .min(1)
          .max(63)
          .optional()
          .describe("The embedding model, by the name health lists. Default: the server's default for a new collection; an existing one keeps its own."),
        embedding_provider: z
          .enum(PROVIDERS)
          .optional()
          .describe("Where indexing embeds this collection's chunks. Default: local for a new collection (the remote service on a server with no local embed endpoint), unchanged for an existing one."),
      },
    },
    handled((a) => createCollection(deps, scope(), { name: a.name, sourceKind: a.source_kind, description: a.description, provider: a.embedding_provider, embeddingModel: a.embedding_model })),
  );

  server.registerTool(
    "snapshot_collections",
    {
      title: "Freeze collections for comparison",
      description: "Copy collections, documents and stored vectors in one database snapshot, without re-embedding or sending text elsewhere. Destinations must not exist. Copies are frozen and excluded from default searches; name them explicitly in search. Useful for comparing retrieval settings on an identical corpus while indexing continues. drop_collection removes a snapshot. Only an administrator of the server may snapshot.",
      inputSchema: { copies: z.array(z.object({ from: collection, name: collection }).strict()).min(1).max(50) },
    },
    handled((a) => snapshotCollections(deps, scope(), a.copies)),
  );

  server.registerTool(
    "drop_collection",
    {
      title: "Drop a collection",
      description: "Delete a collection and everything indexed in it (documents, chunks, embeddings). The source files are not touched; indexing them again rebuilds it. Only an administrator of the server may drop a collection.",
      inputSchema: { name: collection },
    },
    handled((a) => dropCollection(deps, scope(), a.name)),
  );

  server.registerTool(
    "index_path",
    {
      title: "Index a file or folder",
      description:
        `Index one file or every file of a folder (${roots}) into a collection. Reads ${SUPPORTED_EXTENSIONS.join(", ")}; ` +
        "PDF pages without a text layer and images are OCRed in the given language. Text is cut into chunks of about 1200 characters that never cross " +
        "a page or a heading, each with a stable id and its location; only chunks not stored already are embedded, and a file whose sha256 is " +
        "unchanged (and was read the same way) is passed over, so running it again only redoes what changed. Links are never followed. One file's failure is reported and the " +
        "rest go on. Chunks are embedded where the collection says (create_collection's embedding_provider); the reply says how many requests and texts, " +
        "and for a remote provider the tokens and neurons it reported. Slow when local: about 1-2 chunks of that size per second on a CPU, and OCR a few seconds per page. " +
        "In a file collection each file is a document under file:<path>. A collection of another kind reads markdown files only, each describing its document in " +
        "YAML frontmatter under the key rag (ref, version, meta, and valid_from and valid_to for a kind with intervals), which is checked against the kind and not indexed; " +
        "a file without a valid one is refused and named. A file whose text is unchanged and whose description changed only has its description written (described).",
      inputSchema: {
        collection,
        path: z
          .string()
          .trim()
          .min(1)
          .describe(`A file or folder ${roots}; a relative path is taken from the first. Links are refused. With rights on, a client that is not an administrator names only paths inside the folders its rights list (paths).`),
        recursive: z.boolean().default(true).describe("Also index the folders inside a folder."),
        language: z
          .string()
          .optional()
          .describe(
            "OCR language as tesseract's codes, e.g. eng, ron, deu. Default: the server's. Give the document's one language: a pair such as ron+eng " +
              "lets the second strip the first's accents. ron also rewrites the old cedilla ş and ţ as ș and ț.",
          ),
        ocr: z.boolean().default(true).describe("OCR PDF pages that have no text layer, and images."),
        force: z.boolean().default(false).describe("Read and chunk files again even when their sha256 is unchanged (embeddings of unchanged chunks are still kept)."),
        prune: z.boolean().default(false).describe("For a folder: also remove from the index the sources under it that are no longer there (only its own files when recursive is false)."),
        max_files: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .default(200)
          .describe("Files read in this call; unchanged files are passed over without counting, so calling again goes on with the rest."),
      },
    },
    handled((a) => writing({ collection: a.collection, reads: [a.path] }, (caller) => indexPath(deps, caller, { collection: a.collection, path: a.path, recursive: a.recursive, language: a.language, ocr: a.ocr, force: a.force, prune: a.prune, maxFiles: a.max_files }))),
  );

  server.registerTool(
    "import_chunks",
    {
      title: "Import chunks with their embeddings",
      description:
        "Store text chunks together with embeddings computed elsewhere, so nothing is embedded here: for a dataset published with its vectors, " +
        "where index_path would embed every text again. The file is JSONL (UTF-8), one document per line, described by the collection's kind: " +
        '{"ref": "<kind>:<identity>", "version": "<the kind\'s version>", "meta": {fields}, "valid_from" and "valid_to" (YYYY-MM-DD, for a kind with intervals), ' +
        '"source" (optional: the document\'s key, ref or ref@version), "sha256": "<hex>" (optional), "chunks": [{"location": "Part 2", "body": "the text", ' +
        '"vector": "<base64 of the vector as little-endian float32>"} or {"location", "body", "embedding": [numbers]}]}. ' +
        `Each document once per file, versions of one reference never overlapping; a file collection is index_path's and refuses imports. A chunk has some text and a vector of exactly the collection's dimension, all finite and normalised (L2 norm ${NORM_RANGE.min} to ${NORM_RANGE.max}). ` +
        `Every line is checked before anything is written, at most ${MAX_IMPORT_DOCUMENTS} documents, and the first line that is wrong is named. ` +
        "model must equal the collection's model exactly, as list_collections shows it (the model's name and revision): a search embeds the question with the collection's own query model, " +
        "so imported vectors must come from that same model, with the same pooling and normalisation, or they are never found. A document whose sha256 is unchanged is passed over " +
        "(without one, it is the hash of its chunks' locations and texts), or only has its description written when that changed, and a changed one keeps the vectors of the chunks whose text and place did not change. " +
        "force rewrites every document and every vector of the file, for vectors made again under the same model name. prune, with a prefix of at least 8 characters, also removes the collection's documents whose source starts with it and is not in the file, after a fully valid import. " +
        "search, expand, similar, read_document and list_sources work on imported documents as on indexed ones, and remove_source removes one by its source exactly as written. No embedding provider is used and nothing is spent.",
      inputSchema: {
        collection,
        file: fileArg("The JSONL file of documents and their chunks", deps.sources.read),
        model: z.string().trim().min(1).max(200).describe("The embedding model the vectors came from, exactly as the collection records it (model@revision, as list_collections shows). A different one is refused and nothing is written."),
        force: z.boolean().default(false).describe("Rewrite every document of the file even when its sha256 is unchanged, and give every chunk the file's vector, the ones already stored too. For vectors made again under the same model name, such as after a fixed pipeline."),
        prune: z.boolean().default(false).describe("After a fully valid import, also remove the collection's documents whose source starts with prefix and is not in the file. Needs prefix."),
        prefix: z
          .string()
          .trim()
          .min(MIN_PREFIX_CHARS)
          .max(500)
          .optional()
          .describe(`For prune: the document keys it may remove start with this (at least ${MIN_PREFIX_CHARS} characters, never starting with /, e.g. legislatie:12345/). Keys outside it are never touched.`),
      },
    },
    handled((a) => writing({ collection: a.collection, reads: [a.file.path] }, (caller) => importChunks(deps, caller, { collection: a.collection, file: fileSourceOf(a.file), model: a.model, force: a.force, prune: a.prune, prefix: a.prefix }))),
  );

  server.registerTool(
    "remove_source",
    {
      title: "Remove a source",
      description: "Remove one indexed file, or every document indexed from files under a folder, from a collection's index; or one document by its key (source) exactly as list_sources shows it, which removes that one only. The files themselves are not touched.",
      inputSchema: {
        collection,
        path: z
          .string()
          .trim()
          .min(1)
          .describe(
            "The absolute path of a file it was read from (list_sources shows it as origin), or a folder above several; or a document's key (source) exactly as list_sources shows it (only that one is removed). Not / itself: drop_collection removes everything. " +
              "With rights on, a path from a client that is not an administrator must be inside the folders its rights list (paths); a key is taken as it is.",
          ),
      },
    },
    handled((a) => writing({ collection: a.collection, removes: a.path }, (caller) => removeSource(deps, caller, a))),
  );

  server.registerTool(
    "list_sources",
    {
      title: "List indexed sources",
      description:
        "The documents of a collection, in key order, a page at a time: each one's key (source), reference, kind, version, metadata, validity, where its original is, " +
        "the file it was read from (origin), sha256, size, format, pages, chunks, when it was indexed and when a feeder last confirmed it (verified).",
      inputSchema: {
        collection,
        prefix: z.string().optional().describe("Only documents whose key starts with this (notes:main/projects/); a path (/srv/docs/) also matches the files read from under it. End a folder with /."),
        where,
        as_of: asOf.describe("For a kind with intervals: only the versions in force on this day, YYYY-MM-DD. Default: every version."),
        limit: z.number().int().min(1).max(500).default(100),
        offset: z.number().int().min(0).default(0),
      },
    },
    handled((a) => listSources(deps, scope(), { collection: a.collection, prefix: a.prefix, where: a.where, asOf: a.as_of, limit: a.limit, offset: a.offset })),
  );

  server.registerTool(
    "search",
    {
      title: "Search",
      description:
        "Find the passages that answer a question, in any language the model reads (a Romanian question finds a Romanian passage worded " +
        "differently). Hybrid: the nearest chunks by embedding and the full-text matches of any of its words (accents ignored), fused by " +
        "reciprocal rank; then the reranker reads the best candidates against the question and decides the order. Collections built with " +
        "different embedding models are each searched with their own, the question embedded once per model. Each result has its " +
        "collection, chunk id, source (the document's key), its ref, source_kind, version, meta, valid_from and valid_to when set, original (where to read " +
        "the original: a url, or a server, tool and arguments), location (page or heading), text and scores. where narrows to documents whose metadata " +
        "meet conditions, as_of picks the version in force on a day for kinds with intervals (today by default), and prefer_recent moves newer documents " +
        "up a little after the reranker. expand reads around a hit, read_document the whole " +
        "document. Query inference can use Cloudflare with local fallback when configured; inference reports the provider and a safe fallback reason. " +
        "Every search needs `also`: write three other phrasings of the question before you call. A question in everyday words often misses " +
        "the passage that says the same thing in the documents' own terms, and those phrasings are what find it.",
      inputSchema: {
        query: z.string().trim().min(1).max(2000).describe("The question, in full sentences: the reranker reads it as written."),
        also: z
          .array(z.string().trim().min(1).max(2000), { error: ALSO_HOW })
          .min(2, { error: ALSO_HOW })
          .max(4)
          .describe(
            "Required: three other phrasings of the same question (at least two, at most four), written before searching, in the terms " +
              "the documents use: a keyword version, and rewordings in other words (for legal texts, the law's own terms for the " +
              "situation; for a question in another language than the documents, a translation into theirs). Each is retrieved like " +
              "the query, the candidates merged, and the reranker reads them against the query. Phrase the question, never guess its answer.",
          ),
        collections: z.array(collection).max(50).optional().describe("Where to search. Default: every regular collection this client may read, excluding snapshots, local-only collections and collections searched only when named (health lists both); name a collection to search it. A scope that holds a local-only collection is always searched with local inference, whatever local_inference, inference_timeout_ms and reranker_model say, and the reply lists those under local_only."),
        source_prefix: z.string().optional().describe("Only documents whose key starts with this (notes:main/projects/); a path (/srv/docs/) also matches the files read from under it. End a folder with /."),
        where,
        as_of: asOf,
        prefer_recent: z
          .boolean()
          .default(false)
          .describe("Move newer documents up a little, by the date their kind keeps (a note's or issue's last change, a consolidation's date), after the reranker: a clearly better passage keeps its place."),
        limit: z.number().int().min(1).max(50).default(5).describe("Results returned."),
        candidates: z.number().int().min(1).max(50).default(20).describe("Fused candidates the reranker reads; more finds more and costs time."),
        rerank: z.boolean().default(true).describe("false returns the fused order, without the reranker: fast, less precise."),
        local_inference: z.boolean().default(false).describe("Use local query embedding and reranking for this call, for privacy or provider comparisons. Default: the server's configured query provider."),
        inference_timeout_ms: z.number().int().min(1).max(30000).optional().describe("Remote inference deadline per request for this call, in milliseconds. Expiry falls back locally; future calls keep the configured deadline."),
        reranker_model: z.enum(CLOUDFLARE_RERANK_MODELS).optional().describe("Workers AI relevance model for this call, when Cloudflare query inference is configured. Default: the server's configured remote reranker. Useful for comparing models on frozen collections."),
        max_chars: z.number().int().min(100).max(5000).default(1200).describe("Each result's text is cut to about this many characters."),
      },
    },
    handled((a) =>
      search(a.local_inference ? { ...deps, inference: undefined } : a.inference_timeout_ms === undefined && a.reranker_model === undefined ? deps : { ...deps, inference: deps.inferenceForOptions?.({ timeoutMs: a.inference_timeout_ms, rerankModel: a.reranker_model }) ?? deps.inference }, scope(), { query: a.query, also: a.also, collections: a.collections, sourcePrefix: a.source_prefix, where: a.where, asOf: a.as_of, preferRecent: a.prefer_recent, limit: a.limit, candidates: a.candidates, rerank: a.rerank, maxChars: a.max_chars }),
    ),
  );

  server.registerTool(
    "expand",
    {
      title: "Read around a hit",
      description: "The chunks just before and after a search result in its document, in order, the hit marked: the context a passage needs, with what the document is (ref, kind, version, meta, original).",
      inputSchema: {
        collection,
        id: z.string().trim().min(1).describe("The chunk id from search."),
        before: z.number().int().min(0).max(20).default(1),
        after: z.number().int().min(0).max(20).default(1),
      },
    },
    handled((a) => expand(deps, scope(), a)),
  );

  server.registerTool(
    "similar",
    {
      title: "Find similar documents",
      description:
        "Finds the documents in a collection that say most nearly the same thing as one of its documents, best first, each with a score (1 for the " +
        "same text, and the same from either document's side), how much of each is found again in the other (forward and backward), and the closest " +
        "pair of passages, which expand can read. Use it to find duplicates and near-duplicates to merge, related documents, or a document's " +
        "closest neighbours before you write a new one. " +
        `A document of more than ${SAMPLE_CHUNKS} chunks, the named one or a result, is compared by ${SAMPLE_CHUNKS} spread evenly through it, and the reply says which (sampled).`,
      inputSchema: {
        collection,
        source: z.string().trim().min(1).describe("The document to compare the others with: its source (key) exactly as list_sources and search show it; a file's absolute path finds the document read from that file."),
        where: where.describe("Only found documents whose metadata meet every condition, as search takes them."),
        as_of: asOf,
        limit: z.number().int().min(1).max(50).default(10).describe("Documents returned."),
        min_score: z.number().min(0).max(1).default(0).describe("Leave out documents scoring below this. The default 0 keeps every candidate except the rare one with a negative score."),
        candidates: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("How many nearest chunks each compared chunk contributes when finding candidate documents; more finds more documents, and costs time."),
      },
      annotations: { openWorldHint: false },
    },
    handled((a) => similar(deps, scope(), { collection: a.collection, source: a.source, limit: a.limit, minScore: a.min_score, candidates: a.candidates, where: a.where, asOf: a.as_of })),
  );

  server.registerTool(
    "read_document",
    {
      title: "Read an indexed document",
      description: "A document's text as indexed, chunk by chunk with each one's location, up to max_chars per call, with what the document is (ref, kind, version, meta, original); next_from continues.",
      inputSchema: {
        collection,
        source: z.string().trim().min(1).describe("The document's key (source), as search or list_sources shows it; a file's absolute path finds the document read from that file."),
        from: z.number().int().min(0).default(0).describe("The first chunk's ordinal."),
        max_chars: z.number().int().min(500).max(100_000).default(20_000),
      },
    },
    handled((a) => readDocument(deps, scope(), { collection: a.collection, source: a.source, from: a.from, maxChars: a.max_chars })),
  );
  server.registerTool(
    "export_collection",
    {
      title: "Export a collection with its embeddings",
      description:
        "Write a collection to a file, to move it to another server without embedding anything again: its description and embedding model, then every " +
        "document (its key, reference, kind, version, metadata, validity, sha256, size and how its text was read) with every chunk's text and stored vector, " +
        "as gzipped JSON lines (.jsonl.gz) in this server's outbox. Only the documents this client may read are written. The reply names the file with its " +
        "path, sha256 and size, and counts the documents and chunks. import_collection reads the file on the other server. Nothing is embedded and nothing is spent.",
      inputSchema: {
        collection,
        prefix: z.string().optional().describe("Only documents whose key starts with this (notes:main/projects/); a path (/srv/docs/) also matches the files read from under it. Default: the whole collection."),
      },
    },
    handled((a) => exportCollection(deps, scope(), { collection: a.collection, prefix: a.prefix })),
  );

  server.registerTool(
    "import_collection",
    {
      title: "Import an exported collection",
      description:
        "Read a file export_collection wrote into an existing collection of this server, keeping every vector, so nothing is embedded again. The " +
        "collection must be embedded with the same model, revision and dimension as the exported one (list_collections shows them); otherwise nothing is " +
        "written. Each document is checked by the collection's own kind of source. rekey rewrites the start of each document's reference on the way in, " +
        "for example from file:/srv/notes/ to notes:main/, which moves files indexed from a folder into a collection kept in step with a notes server: its " +
        "metadata then comes from the new reference (a note's layer and path) and from what was exported (when it changed), and its version is marked " +
        "unknown, so the notes follower describes it again without embedding its unchanged text. A document already stored with the same sha256 is skipped. " +
        "A document the kind refuses, or one this client may not write, is refused and named by its line, and the rest go on. The reply counts the " +
        "documents added, skipped and refused.",
      inputSchema: {
        file: fileArg("The .jsonl.gz file export_collection wrote", deps.sources.read),
        collection: collection.describe("The collection to import into, as list_collections shows it: it must exist, and this client must be allowed to write it."),
        rekey: z
          .object({
            from: z.string().min(1).max(2000).describe("What each reference starts with now, as list_sources shows it (file:/srv/notes/)."),
            to: z.string().min(1).max(2000).describe("What it starts with instead (notes:main/)."),
          })
          .strict()
          .optional()
          .describe("Rewrite the start of each document's reference. A document whose reference does not start with from is refused."),
      },
    },
    handled((a) => writing({ collection: a.collection, reads: [a.file.path] }, (caller) => importCollection(deps, caller, { file: fileSourceOf(a.file), collection: a.collection, rekey: a.rekey }))),
  );
};

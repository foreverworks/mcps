import { callSignal, reportProgress, type FileSource } from "@foreverworks/mcp-kit";

import { chunkId } from "../../domain/chunk.js";
import { fail, inputError } from "../../domain/errors.js";
import { importExtraction, parseImport, type ImportedDocument } from "../../domain/importChunks.js";
import { sameDescription } from "../../domain/sources/document.js";
import { FILE } from "../../domain/sources/file.js";
import { partitionRefusal, type Scope } from "../../domain/scope.js";
import { requireRealPath, writeGate } from "./access.js";
import type { ChunkToStore, Deps, DocumentToStore } from "../ports.js";
import { kindOfCollection, refuseRemoteForLocalOnly } from "./collections.js";
import { toStore } from "./indexing.js";

/** How many entries each list in a reply shows; the counts always cover everything. */
const LISTED = 25;

/** Sources a prune's listing reads per page. */
const PAGE = 500;

/** A prefix this short could name a whole corpus: a prune needs one that names its part of it. */
export const MIN_PREFIX_CHARS = 8;

export type ImportArgs = {
  readonly collection: string;
  readonly file: FileSource;
  readonly model: string;
  readonly force: boolean;
  readonly prune: boolean;
  readonly prefix?: string | undefined;
};

type Written = { readonly source: string; readonly chunks: number; readonly added: number; readonly kept: number; readonly removed: number; readonly rewritten?: number };

const cancelled = (): boolean => callSignal()?.aborted === true;

/**
 * Chunks with the ids indexing would give them: the same source, location and
 * text at the same place has the same id, a repeated one counted so it has its own.
 */
const chunksOf = (document: ImportedDocument) => {
  const seen = new Map<string, number>();
  return document.chunks.map((c, ordinal) => {
    const key = `${c.location}\n${c.body}`;
    const repeat = seen.get(key) ?? 0;
    seen.set(key, repeat + 1);
    return { id: chunkId(document.source, c.location, c.body, repeat), ordinal, location: c.location, body: c.body, vector: c.vector };
  });
};

/**
 * Saves one document. The chunks the index holds already keep the vector they
 * have; the others get the one the file gives. If another call removed some of
 * the kept ones meanwhile, the save is tried once more with those as new, so a
 * document is never stored without chunks it claims.
 */
const saveOne = async (deps: Deps, scope: Scope, collection: string, extraction: string, document: ImportedDocument, force: boolean): Promise<Written> => {
  const chunks = chunksOf(document);
  const stored: DocumentToStore = { source: document.source, ...toStore(document.described), sha256: document.sha256, size: document.size, kind: "import", pages: undefined, extraction };
  let known = await deps.store.chunkIds(scope, collection, document.source);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // With force every chunk carries the file's vector, so the store overwrites the one it has.
    const list: ChunkToStore[] = chunks.map(({ vector, ...c }) => ({ ...c, embedding: known.has(c.id) && !force ? undefined : Array.from(vector) }));
    const result = await deps.store.saveDocument(scope, collection, stored, list);
    if (result.saved) return { source: document.source, chunks: chunks.length, added: result.added, kept: result.kept, removed: result.removed, ...(force ? { rewritten: chunks.filter((c) => known.has(c.id)).length } : {}) };
    const missing = new Set(result.missing);
    known = new Set([...known].filter((id) => !missing.has(id)));
  }
  return fail(inputError(`${document.source} was changed in the index by another call while this one imported it; import it again`));
};

/** Every source of the collection under the prefix that the file does not hold. */
const staleSources = async (deps: Deps, scope: Scope, collection: string, prefix: string, present: ReadonlySet<string>): Promise<readonly string[]> => {
  const stale: string[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { rows } = await deps.store.documents(scope, collection, { prefixes: [prefix], limit: PAGE, offset });
    stale.push(...rows.map((r) => r.source).filter((s) => !present.has(s)));
    if (rows.length < PAGE) return stale;
  }
};

/**
 * Stores chunks whose embeddings were made elsewhere, by the model the
 * collection records, so nothing is embedded here. The whole file is checked
 * before the first write (domain/importChunks.ts), and so is the model:
 * vectors from another model, or another pooling, would sit in the index and
 * never be found by a question embedded with the collection's own.
 *
 * Each line is described by the collection's kind (domain/sources), and the
 * document is stored under the key that gives. A file collection is
 * index_path's, and refuses imports. A document whose text is unchanged is
 * confirmed, or has its description written anew when that changed, and a
 * version of a kind with intervals first takes over the document a migration
 * left under its bare reference, so its embeddings are kept.
 */
export const importChunks = async (deps: Deps, scope: Scope, args: ImportArgs) => {
  const started = deps.now().getTime();
  if (args.prune && args.prefix === undefined) return fail(inputError("prune needs prefix: the sources it may remove are those that start with it"));
  if (!args.prune && args.prefix !== undefined) return fail(inputError("prefix is only for prune: set prune to true, or leave prefix out"));
  if (args.prefix !== undefined && (args.prefix.length < MIN_PREFIX_CHARS || args.prefix.startsWith("/")))
    return fail(inputError(`prefix must be at least ${MIN_PREFIX_CHARS} characters and must not start with /: it names imported sources such as url:https://example.org/doc, never files`));
  // Refused before the file is read; the store refuses each write itself all the same.
  const collection = await writeGate(deps, scope, { collection: args.collection, reads: [args.file.path] });
  if (collection.snapshot) return fail(inputError("a snapshot is frozen; import into a regular collection"));
  const kind = kindOfCollection(collection);
  if (kind.name === FILE.name) return fail(inputError(`collection "${collection.name}" holds files, which index_path reads from their folder; import into a collection of another kind`));
  refuseRemoteForLocalOnly(deps, collection.name, collection.provider);
  if (args.model !== collection.model)
    return fail(inputError(`the vectors come from ${args.model}, and collection "${collection.name}" holds ${collection.model} vectors: only that model's own can be imported, as a question is embedded with it`));
  const tables = (await deps.store.status()).dimension;
  if (tables !== undefined && tables !== collection.dimension)
    return fail({ kind: "mismatch", message: `collection "${collection.name}" records ${collection.dimension}-dimension vectors and the tables hold ${tables}` });

  const file = await deps.sources.read(args.file);
  // The file as opened, links resolved: inside the client's folders as well, or nothing of it is used.
  if (file.path !== undefined) await requireRealPath(deps, scope, file.path);
  const parsed = parseImport(file.bytes, collection.dimension, kind);
  if (!parsed.ok) return fail(inputError(parsed.line === 0 ? parsed.message : `line ${parsed.line}: ${parsed.message}`));
  // A document of a partition the client does not see is refused with the whole file, before anything is written.
  for (const d of parsed.documents) {
    const hidden = partitionRefusal(scope, d.described.kind, d.described.ref);
    if (hidden !== undefined) return fail({ ...hidden, message: `line ${d.line}: ${hidden.message}` });
  }

  const extraction = importExtraction(collection.model);
  const documents = parsed.documents;
  const imported: Written[] = [];
  const unchanged: string[] = [];
  const described: string[] = [];
  let stopped = false;
  for (const [i, document] of documents.entries()) {
    if (cancelled()) {
      stopped = true;
      break;
    }
    if (i % 100 === 0) reportProgress(i, documents.length, document.source);
    if (kind.versioning === "intervals") await deps.store.adoptUnversioned(scope, collection.name, document.described.ref, document.source);
    const existing = await deps.store.document(scope, collection.name, document.source);
    if (!args.force && existing !== undefined && existing.sha256 === document.sha256 && existing.extraction === extraction) {
      if (sameDescription(existing, document.described)) unchanged.push(document.source);
      else {
        await deps.store.describeDocument(scope, collection.name, document.source, toStore(document.described));
        described.push(document.source);
      }
    } else imported.push(await saveOne(deps, scope, collection.name, extraction, document, args.force));
  }
  for (let i = 0; i < unchanged.length; i += PAGE) await deps.store.verifyDocuments(scope, collection.name, unchanged.slice(i, i + PAGE));

  // Cancelled during the last document: it was saved, but a prune would go on past the client's stop.
  if (cancelled()) stopped = true;
  const pruneSkipped = !args.prune ? undefined : stopped ? "the call was cancelled" : undefined;
  let pruned: readonly string[] = [];
  if (args.prune && args.prefix !== undefined && pruneSkipped === undefined) {
    pruned = await staleSources(deps, scope, collection.name, args.prefix, new Set(documents.map((d) => d.source)));
    for (let i = 0; i < pruned.length; i += PAGE) await deps.store.removeDocuments(scope, collection.name, pruned.slice(i, i + PAGE));
  }
  const sum = (pick: (w: Written) => number) => imported.reduce((n, w) => n + pick(w), 0);
  return {
    collection: collection.name,
    model: collection.model,
    file: { name: file.name, sha256: file.sha256, size: file.size },
    documents: documents.length,
    imported: imported.length,
    unchanged: unchanged.length,
    ...(described.length > 0 ? { described: described.length } : {}),
    added: sum((w) => w.added),
    kept: sum((w) => w.kept),
    removed: sum((w) => w.removed),
    ...(args.force ? { rewritten: sum((w) => w.rewritten ?? 0) } : {}),
    ...(args.prune ? { pruned: pruned.length, ...(pruneSkipped === undefined ? {} : { prune_skipped: pruneSkipped }) } : {}),
    seconds: Math.round((deps.now().getTime() - started) / 100) / 10,
    ...(stopped ? { cancelled: true } : {}),
    ...(imported.length > 0 ? { imported_sources: imported.slice(0, LISTED) } : {}),
    ...(unchanged.length > 0 ? { unchanged_sources: unchanged.slice(0, LISTED) } : {}),
    ...(described.length > 0 ? { described_sources: described.slice(0, LISTED) } : {}),
    ...(pruned.length > 0 ? { pruned_sources: pruned.slice(0, LISTED) } : {}),
  };
};

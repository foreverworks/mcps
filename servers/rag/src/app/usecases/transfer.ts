import { callSignal, reportProgress, type FileSource } from "@foreverworks/mcp-kit";
import { gunzipSync } from "node:zlib";

import { fail, inputError } from "../../domain/errors.js";
import { partitionRefusal, type Scope } from "../../domain/scope.js";
import { requireRealPath, writeGate } from "./access.js";
import { documentLine, EXPORT_FORMAT, headerLine, parseExport, rekeyedChunks, retarget, type Rekey } from "../../domain/transfer.js";
import type { Deps, DocumentToStore } from "../ports.js";
import { findCollection, kindOfCollection, pathPrefixes } from "./collections.js";

/** Documents read from the store per page while exporting. */
const PAGE = 200;

/** How many entries each list in a reply shows; the counts always cover everything. */
const LISTED = 25;

/** The most bytes an export may hold once unpacked: past it the file is refused rather than read into memory. */
export const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;

const cancelled = (): boolean => callSignal()?.aborted === true;

/** The file's name: the collection's and the moment, so two exports never take each other's place. */
const exportName = (collection: string, now: Date): string => `rag-export-${collection}-${now.toISOString().replace(/[:.]/gu, "-")}.jsonl.gz`;

/**
 * Writes a collection, or the part of it whose keys start with `prefix`, to a gzipped JSONL file in the outbox
 * (domain/transfer.ts): its description and model, then each document the caller's scope sees with every chunk
 * and its stored embedding. Nothing is embedded or sent anywhere; import_collection reads the file on another
 * server.
 */
export const exportCollection = async (deps: Deps, scope: Scope, args: { readonly collection: string; readonly prefix?: string | undefined }) => {
  const collection = await findCollection(deps, scope, args.collection);
  const prefixes = pathPrefixes(args.prefix);
  let documents = 0;
  let chunks = 0;
  async function* lines(): AsyncIterable<string> {
    yield headerLine({
      rag_export: EXPORT_FORMAT,
      collection: { name: collection.name, description: collection.description, source_kind: collection.source_kind, model: collection.model, dimension: collection.dimension },
      ...(args.prefix === undefined ? {} : { prefix: args.prefix }),
    });
    let after: string | undefined;
    for (;;) {
      if (cancelled()) return fail(inputError("the call was cancelled; the file was not written"));
      const page = await deps.store.exportDocuments(scope, collection.name, { prefixes, after, limit: PAGE });
      for (const d of page) {
        yield documentLine({ ...d, ref: d.ref, source_kind: d.source_kind, version: d.version, chunks: d.chunkRows });
        documents += 1;
        chunks += d.chunkRows.length;
      }
      reportProgress(documents, documents + (page.length < PAGE ? 0 : PAGE), page.at(-1)?.source ?? "");
      if (page.length < PAGE) return;
      after = page.at(-1)?.source;
    }
  }
  const saved = await deps.outbox.save(exportName(collection.name, deps.now()), lines());
  return {
    collection: collection.name,
    ...(collection.source_kind === null ? {} : { source_kind: collection.source_kind }),
    model: collection.model,
    dimension: collection.dimension,
    ...(args.prefix === undefined ? {} : { prefix: args.prefix }),
    documents,
    chunks,
    file: saved,
  };
};

export type ImportCollectionArgs = { readonly file: FileSource; readonly collection: string; readonly rekey?: Rekey | undefined };

/**
 * Reads a file export_collection wrote into a collection of this server, keeping every embedding: the
 * destination must be embedded by the same model, revision and dimension as the source was (refused
 * otherwise, before anything is written). Each document is described by the destination's kind (its reference
 * rewritten by `rekey` when given, domain/transfer.ts), its chunk ids made for its new key, and stored with the
 * text, the sha256 and the way of reading it had, so the destination's feeder finds its text unchanged. A
 * document already stored with the same sha256 is skipped; one the destination's kind refuses, or of a
 * partition the caller does not see, is refused and named by its line, and the rest go on.
 */
export const importCollection = async (deps: Deps, scope: Scope, args: ImportCollectionArgs) => {
  const started = deps.now().getTime();
  // Refused before the file is read; the store refuses each write itself all the same.
  const collection = await writeGate(deps, scope, { collection: args.collection, reads: [args.file.path] });
  if (collection.snapshot) return fail(inputError("a snapshot is frozen; import into a regular collection"));
  const kind = kindOfCollection(collection);
  if (args.rekey !== undefined && (args.rekey.from === "" || args.rekey.to === "")) return fail(inputError("rekey needs both from and to, neither empty"));

  const file = await deps.sources.read(args.file);
  // The file as opened, links resolved: inside the client's folders as well, or nothing of it is used.
  if (file.path !== undefined) await requireRealPath(deps, scope, file.path);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(gunzipSync(file.bytes, { maxOutputLength: MAX_UNPACKED_BYTES }));
  } catch {
    return fail(inputError(`${file.name} is not a gzipped UTF-8 export of at most ${MAX_UNPACKED_BYTES / 1024 / 1024} MiB unpacked: export_collection writes one`));
  }
  const parsed = parseExport(text);
  if (!parsed.ok) return fail(inputError(parsed.line === 0 ? parsed.message : `line ${parsed.line}: ${parsed.message}`));
  const source = parsed.header.collection;
  if (source.model !== collection.model || source.dimension !== collection.dimension)
    return fail({
      kind: "mismatch",
      message: `the export holds ${source.model} vectors of ${source.dimension} dimensions, and collection "${collection.name}" holds ${collection.model} ones of ${collection.dimension}: only the same model's vectors can be imported, as a question is embedded with it`,
    });

  let added = 0;
  let chunks = 0;
  const skipped: string[] = [];
  const refusedDocuments: { readonly line: number; readonly source: string; readonly error: string }[] = [];
  let stopped = false;
  for (const [i, doc] of parsed.documents.entries()) {
    if (cancelled()) {
      stopped = true;
      break;
    }
    if (i % 100 === 0) reportProgress(i, parsed.documents.length, doc.source);
    const target = retarget(doc, kind, args.rekey);
    if (!target.ok) {
      refusedDocuments.push({ line: doc.line, source: doc.source, error: target.error });
      continue;
    }
    const { described, origin } = target.value;
    const hidden = partitionRefusal(scope, described.kind, described.ref);
    if (hidden !== undefined) {
      refusedDocuments.push({ line: doc.line, source: described.key, error: hidden.message });
      continue;
    }
    const existing = await deps.store.document(scope, collection.name, described.key);
    if (existing !== undefined && existing.sha256 === doc.sha256) {
      skipped.push(described.key);
      continue;
    }
    const stored: DocumentToStore = {
      source: described.key,
      source_kind: described.kind,
      ref: described.ref,
      version: described.version,
      meta: described.meta,
      ...(described.validFrom === undefined ? {} : { valid_from: described.validFrom }),
      ...(described.validTo === undefined ? {} : { valid_to: described.validTo }),
      ...(origin === undefined ? {} : { origin }),
      sha256: doc.sha256,
      size: doc.size,
      kind: doc.kind,
      pages: doc.pages,
      extraction: doc.extraction,
    };
    const list = rekeyedChunks(described.key, doc.chunks);
    const result = await deps.store.saveDocument(scope, collection.name, stored, list);
    if (!result.saved) {
      refusedDocuments.push({ line: doc.line, source: described.key, error: "changed by another call meanwhile; import the file again" });
      continue;
    }
    added += 1;
    chunks += list.length;
  }
  return {
    collection: collection.name,
    model: collection.model,
    file: { name: file.name, sha256: file.sha256, size: file.size },
    from: { collection: source.name, source_kind: source.source_kind, ...(parsed.header.prefix === undefined ? {} : { prefix: parsed.header.prefix }) },
    ...(args.rekey === undefined ? {} : { rekey: args.rekey }),
    documents: parsed.documents.length,
    added,
    skipped: skipped.length,
    refused: refusedDocuments.length,
    chunks_added: chunks,
    embedded: 0,
    seconds: Math.round((deps.now().getTime() - started) / 100) / 10,
    ...(stopped ? { cancelled: true } : {}),
    ...(refusedDocuments.length > 0 ? { refused_documents: refusedDocuments.slice(0, LISTED) } : {}),
    ...(skipped.length > 0 ? { skipped_sources: skipped.slice(0, LISTED) } : {}),
  };
};

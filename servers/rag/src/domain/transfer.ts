import { decodeBase64Strict, parseSha256 } from "@foreverworks/mcp-kit";

import { chunkId } from "./chunk.js";
import { describeDocument, type Described } from "./sources/document.js";
import { parseRef, type Meta, type SourceKind } from "./sources/kind.js";
import { rekey as rekeyRef } from "./sources/migration.js";

/**
 * The file export_collection writes and import_collection reads: JSONL, one JSON object per line, gzipped.
 * The first line describes the collection; each line after it is one document with every chunk and its stored
 * embedding (base64 of little-endian float32, the precision the index keeps them in), so a collection moves
 * between servers without any text embedded again:
 *
 *   {"rag_export": 1, "collection": {"name", "description", "source_kind", "model", "dimension"}, "prefix"?: "..."}
 *   {"source", "ref", "source_kind", "version", "meta", "valid_from"?, "valid_to"?, "sha256", "size", "kind", "pages"?,
 *    "extraction", "origin"?, "chunks": [{"location", "body", "vector"}]}
 *
 * Pure: the use case (app/usecases/transfer.ts) reads and writes the file and the store.
 */

export const EXPORT_FORMAT = 1;

export type ExportHeader = {
  readonly rag_export: number;
  readonly collection: { readonly name: string; readonly description: string; readonly source_kind: string | null; readonly model: string; readonly dimension: number };
  readonly prefix?: string | undefined;
};

export type ExportChunk = { readonly location: string; readonly body: string; readonly vector: Float32Array };

/** One document of an export as read back. */
export type ExportLine = {
  readonly line: number;
  readonly source: string;
  readonly ref: string | undefined;
  readonly source_kind: string | undefined;
  readonly version: string | undefined;
  readonly meta: Meta;
  readonly valid_from?: string | undefined;
  readonly valid_to?: string | undefined;
  readonly sha256: string;
  readonly size: number;
  readonly kind: string;
  readonly pages?: number | undefined;
  readonly extraction: string;
  readonly origin?: string | undefined;
  readonly chunks: readonly ExportChunk[];
};

/** A vector as an export carries it: little-endian float32, base64. */
export const encodeVector = (vector: readonly number[]): string => {
  const bytes = Buffer.alloc(vector.length * 4);
  vector.forEach((x, i) => bytes.writeFloatLE(x, i * 4));
  return bytes.toString("base64");
};

export const headerLine = (header: ExportHeader): string => `${JSON.stringify(header)}\n`;

/** One document as its line, chunks in reading order. */
export const documentLine = (d: Omit<ExportLine, "line" | "chunks"> & { readonly chunks: readonly { readonly location: string; readonly body: string; readonly embedding: readonly number[] }[] }): string =>
  `${JSON.stringify({
    source: d.source,
    ...(d.ref === undefined ? {} : { ref: d.ref }),
    ...(d.source_kind === undefined ? {} : { source_kind: d.source_kind }),
    ...(d.version === undefined ? {} : { version: d.version }),
    meta: d.meta,
    ...(d.valid_from === undefined ? {} : { valid_from: d.valid_from }),
    ...(d.valid_to === undefined ? {} : { valid_to: d.valid_to }),
    sha256: d.sha256,
    size: d.size,
    kind: d.kind,
    ...(d.pages === undefined ? {} : { pages: d.pages }),
    extraction: d.extraction,
    ...(d.origin === undefined ? {} : { origin: d.origin }),
    chunks: d.chunks.map((c) => ({ location: c.location, body: c.body, vector: encodeVector(c.embedding) })),
  })}\n`;

export type ParsedExport =
  | { readonly ok: true; readonly header: ExportHeader; readonly documents: readonly ExportLine[] }
  | { readonly ok: false; /** 0 for the file as a whole. */ readonly line: number; readonly message: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const optionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === "string";

const parseHeader = (value: unknown): ExportHeader | string => {
  if (!isObject(value) || value["rag_export"] === undefined) return "the first line is not an export's header: this is not a file export_collection wrote";
  if (value["rag_export"] !== EXPORT_FORMAT) return `the file is export format ${String(value["rag_export"])}, and this server reads format ${EXPORT_FORMAT}`;
  const c = value["collection"];
  if (!isObject(c) || typeof c["name"] !== "string" || typeof c["model"] !== "string" || typeof c["dimension"] !== "number" || !Number.isInteger(c["dimension"]))
    return "the header does not describe the collection (name, model, dimension)";
  const sourceKind = c["source_kind"];
  if (sourceKind !== null && typeof sourceKind !== "string") return "the header's source_kind is not a kind's name";
  if (!optionalString(value["prefix"])) return "the header's prefix is not text";
  return {
    rag_export: EXPORT_FORMAT,
    collection: { name: c["name"], description: typeof c["description"] === "string" ? c["description"] : "", source_kind: sourceKind, model: c["model"], dimension: c["dimension"] },
    ...(value["prefix"] === undefined ? {} : { prefix: value["prefix"] }),
  };
};

const parseChunks = (value: unknown, dimension: number): readonly ExportChunk[] | string => {
  if (!Array.isArray(value)) return '"chunks" must be an array';
  const out: ExportChunk[] = [];
  for (const [at, chunk] of value.entries()) {
    if (!isObject(chunk) || typeof chunk["location"] !== "string" || typeof chunk["body"] !== "string" || typeof chunk["vector"] !== "string")
      return `chunk ${at + 1}: each chunk has location, body and vector`;
    const bytes = decodeBase64Strict(chunk["vector"]);
    if (bytes === undefined || bytes.length !== dimension * 4) return `chunk ${at + 1}: the vector is not ${dimension} float32 values in base64`;
    const vector = new Float32Array(dimension);
    for (let i = 0; i < dimension; i += 1) vector[i] = bytes.readFloatLE(i * 4);
    if (!vector.every((x) => Number.isFinite(x))) return `chunk ${at + 1}: the vector holds a value that is not a finite number`;
    out.push({ location: chunk["location"], body: chunk["body"], vector });
  }
  return out;
};

/** Reads an export whole; the first line that is wrong is the answer, before anything is written. */
export const parseExport = (text: string): ParsedExport => {
  const rows = text.split("\n");
  let header: ExportHeader | undefined;
  const documents: ExportLine[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of rows.entries()) {
    const line = index + 1;
    if (raw.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, line, message: "not valid JSON" };
    }
    if (header === undefined) {
      const parsed = parseHeader(value);
      if (typeof parsed === "string") return { ok: false, line, message: parsed };
      header = parsed;
      continue;
    }
    if (!isObject(value)) return { ok: false, line, message: "not a JSON object" };
    const { source, ref, source_kind, version, meta, valid_from, valid_to, sha256, size, kind, pages, extraction, origin } = value;
    if (typeof source !== "string" || source === "") return { ok: false, line, message: '"source" must be the document\'s key' };
    if (seen.has(source)) return { ok: false, line, message: `${JSON.stringify(source.slice(0, 80))} is in the file twice` };
    seen.add(source);
    if (!optionalString(ref) || !optionalString(source_kind) || !optionalString(version) || !optionalString(valid_from) || !optionalString(valid_to) || !optionalString(origin))
      return { ok: false, line, message: "ref, source_kind, version, valid_from, valid_to and origin are text when given" };
    if (!isObject(meta)) return { ok: false, line, message: '"meta" must be an object' };
    const hash = typeof sha256 === "string" ? parseSha256(sha256) : undefined;
    if (hash === undefined) return { ok: false, line, message: '"sha256" must be 64 hex characters' };
    if (typeof size !== "number" || !Number.isInteger(size) || size < 0) return { ok: false, line, message: '"size" must be a whole number of bytes' };
    if (typeof kind !== "string" || typeof extraction !== "string") return { ok: false, line, message: '"kind" and "extraction" must be text' };
    if (pages !== undefined && (typeof pages !== "number" || !Number.isInteger(pages))) return { ok: false, line, message: '"pages" must be a whole number' };
    const chunks = parseChunks(value["chunks"], header.collection.dimension);
    if (typeof chunks === "string") return { ok: false, line, message: chunks };
    documents.push({
      line,
      source,
      ref,
      source_kind,
      version,
      meta: meta as Meta,
      ...(valid_from === undefined ? {} : { valid_from }),
      ...(valid_to === undefined ? {} : { valid_to }),
      sha256: hash,
      size,
      kind,
      ...(pages === undefined ? {} : { pages }),
      extraction,
      ...(origin === undefined ? {} : { origin }),
      chunks,
    });
  }
  if (header === undefined) return { ok: false, line: 0, message: "the file is empty" };
  return { ok: true, header, documents };
};

/** The rewrite of each document's reference on the way in: a reference starting with `from` starts with `to` instead (the migration plan's prefix rule). */
export type Rekey = { readonly from: string; readonly to: string };

export type Retargeted = { readonly described: Described; readonly origin: string | undefined };

/**
 * One exported document as the destination collection's kind describes it, through that kind's one validation
 * (describeDocument): its reference rewritten by `rekey` when given; its metadata the exported ones the kind
 * declares, and, for a field the reference also names (a note's layer and path), the reference's part; its
 * version kept when the kind is the same and the export has one, and otherwise what can be known without the
 * original: a sha256 version is the exported sha256, a number is 0 (unknown, so the kind's feeder describes it
 * again from the original without embedding anything, its text being the same). A document stored before
 * versions were (its row has none) is exported without one, so within one kind it takes that derived version
 * too. The file it was read from is kept only when nothing about its reference changed.
 */
export const retarget = (doc: ExportLine, kind: SourceKind, rekey: Rekey | undefined): { readonly ok: true; readonly value: Retargeted } | { readonly ok: false; readonly error: string } => {
  if (doc.ref === undefined) return { ok: false, error: "the document has no reference (its collection was made before source kinds)" };
  let ref = doc.ref;
  if (rekey !== undefined) {
    const mapped = rekeyRef(kind, { rule: "prefix", from: rekey.from, to: rekey.to }, doc.ref);
    if (!mapped.ok) return { ok: false, error: `${JSON.stringify(doc.ref.slice(0, 200))}: ${mapped.error}` };
    ref = mapped.value.ref;
  }
  const parsed = parseRef(kind, ref);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const sameKind = doc.source_kind === kind.name;
  const meta: Record<string, unknown> = {};
  for (const field of Object.keys(kind.fields)) {
    const part = parsed.parts[field];
    if (part !== undefined) meta[field] = part;
    else if (doc.meta[field] !== undefined) meta[field] = doc.meta[field];
  }
  const derived = kind.versionType === "sha256" ? doc.sha256 : kind.versionType === "int" ? "0" : undefined;
  const version = (sameKind ? doc.version : undefined) ?? derived;
  const described = describeDocument(kind, {
    ref,
    version,
    meta,
    ...(kind.versioning === "intervals" ? { valid_from: doc.valid_from, valid_to: doc.valid_to } : {}),
  });
  if (!described.ok) return described;
  return { ok: true, value: { described: described.value, origin: sameKind && ref === doc.ref ? doc.origin : undefined } };
};

/** The chunks of a document under its new key, with the ids indexing gives them (chunkId, a repeat counted) and their vectors kept. */
export const rekeyedChunks = (key: string, chunks: readonly ExportChunk[]) => {
  const seen = new Map<string, number>();
  return chunks.map((c, ordinal) => {
    const at = `${c.location}\n${c.body}`;
    const repeat = seen.get(at) ?? 0;
    seen.set(at, repeat + 1);
    return { id: chunkId(key, c.location, c.body, repeat), ordinal, location: c.location, body: c.body, embedding: Array.from(c.vector) };
  });
};

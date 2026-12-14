import { decodeBase64Strict, parseSha256, sha256Of } from "@foreverworks/mcp-kit";

import { describeDocument, overlapping, type Described } from "./sources/document.js";
import type { SourceKind } from "./sources/kind.js";

/**
 * The file import_chunks reads: JSONL, UTF-8, one document per line, described by the collection's kind
 * (domain/sources): its reference, version and metadata, and for a kind with intervals the days its version
 * is valid,
 *
 *   {"ref": "legislatie:12345/art-2", "version": "2024-01-01", "meta": {...}, "valid_from": "2024-01-01", "valid_to"?: "2025-01-01",
 *    "source"?: "legislatie:12345/art-2@2024-01-01", "sha256": "<hex>"?,
 *    "chunks": [{"location": "Part 2", "body": "text", "vector": "<base64 of little-endian float32>"}
 *               | {"location": "Part 2", "body": "text", "embedding": [0.01, ...]}]}
 *
 * The document is stored under its key (domain/sources/document.ts): `source` may be left out, and when it is
 * given it must be that key. A kind whose version is a sha256 (`url`) takes the document's sha256 as its version
 * when the line gives none. Everything is checked here, line by line, before anything is written: the
 * caller gets the number of the first line that is wrong.
 */

/** Documents one file may hold. */
export const MAX_IMPORT_DOCUMENTS = 50_000;
/** Chunks one document may hold. */
export const MAX_DOCUMENT_CHUNKS = 100_000;
/** A source is a name, not a text. */
export const MAX_SOURCE_CHARS = 2000;
export const MAX_LOCATION_CHARS = 1000;
/** Postgres refuses a full-text vector over 1 MB; a body this long is no passage. */
export const MAX_BODY_CHARS = 100_000;
/** The vectors of the models this serves are normalised; one that is not was made with another pooling. */
export const NORM_RANGE = { min: 0.98, max: 1.02 } as const;

export type ImportedChunk = { readonly location: string; readonly body: string; readonly vector: Float32Array };

export type ImportedDocument = {
  /** The line of the file it came from, 1-based. */
  readonly line: number;
  /** Its key: the one place it is stored. */
  readonly source: string;
  readonly described: Described;
  /** The given sha256, else the hash of the chunks' (location, body) list. */
  readonly sha256: string;
  /** Bytes of its line. */
  readonly size: number;
  readonly chunks: readonly ImportedChunk[];
};

export type ParsedImport =
  | { readonly ok: true; readonly documents: readonly ImportedDocument[] }
  | { readonly ok: false; /** 0 when the fault is the file's as a whole. */ readonly line: number; readonly message: string };

const bad = (line: number, message: string): ParsedImport => ({ ok: false, line, message });

/** Source and location are joined with newlines into a chunk id, and a name with a control character is no name. */
const CONTROL = /[\u0000-\u001f\u007f]/u;

const DOCUMENT_KEYS = new Set(["source", "sha256", "chunks", "ref", "version", "meta", "valid_from", "valid_to"]);
const CHUNK_KEYS = new Set(["location", "body", "vector", "embedding"]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const unknownKey = (value: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined => Object.keys(value).find((k) => !allowed.has(k));

/** The document's hash when none is given: what a change of text or place alters, the vectors aside. */
export const documentSha256 = (chunks: readonly { readonly location: string; readonly body: string }[]): string =>
  sha256Of(Buffer.from(JSON.stringify(chunks.map((c) => [c.location, c.body])), "utf8"));

const normOf = (v: ArrayLike<number>): number => {
  let sum = 0;
  for (let i = 0; i < v.length; i += 1) sum += (v[i] as number) ** 2;
  return Math.sqrt(sum);
};

/** A chunk's vector from either encoding, or what is wrong with it. */
const vectorOf = (chunk: Record<string, unknown>, dimension: number): Float32Array | string => {
  const hasVector = "vector" in chunk;
  const hasEmbedding = "embedding" in chunk;
  if (hasVector === hasEmbedding) return 'give each chunk exactly one of "vector" (base64 of little-endian float32) or "embedding" (an array of numbers)';
  let out: Float32Array;
  if (hasVector) {
    if (typeof chunk["vector"] !== "string") return '"vector" must be a base64 string';
    const bytes = decodeBase64Strict(chunk["vector"]);
    if (bytes === undefined) return '"vector" is not standard base64 with its padding';
    if (bytes.length !== dimension * 4) return `"vector" holds ${bytes.length} bytes: ${dimension} little-endian float32 values are ${dimension * 4} bytes`;
    out = new Float32Array(dimension);
    for (let i = 0; i < dimension; i += 1) out[i] = bytes.readFloatLE(i * 4);
  } else {
    const given = chunk["embedding"];
    if (!Array.isArray(given)) return '"embedding" must be an array of numbers';
    if (given.length !== dimension) return `"embedding" holds ${given.length} numbers, the collection's vectors have ${dimension}`;
    if (!given.every((x) => typeof x === "number")) return '"embedding" must hold only numbers';
    out = Float32Array.from(given as number[]);
  }
  if (!out.every((x) => Number.isFinite(x))) return "the vector holds a value that is not a finite number";
  const norm = normOf(out);
  if (norm < NORM_RANGE.min || norm > NORM_RANGE.max) return `the vector's L2 norm is ${Math.round(norm * 1e4) / 1e4}, outside ${NORM_RANGE.min} to ${NORM_RANGE.max}: the model's vectors are normalised, so these were made with another pooling or are not normalised`;
  return out;
};

const parseChunk = (value: unknown, dimension: number): ImportedChunk | string => {
  if (!isObject(value)) return "must be an object";
  const extra = unknownKey(value, CHUNK_KEYS);
  if (extra !== undefined) return `unknown key "${extra}"`;
  const { location, body } = value;
  if (typeof location !== "string") return '"location" must be a string';
  if (location.length > MAX_LOCATION_CHARS) return `"location" is over ${MAX_LOCATION_CHARS} characters`;
  if (typeof body !== "string" || body.trim() === "") return '"body" must be a string with some text in it';
  if (body.length > MAX_BODY_CHARS) return `"body" is over ${MAX_BODY_CHARS} characters`;
  if (CONTROL.test(location)) return '"location" holds a control character';
  if (body.includes("\u0000")) return "a NUL character cannot be stored";
  const vector = vectorOf(value, dimension);
  return typeof vector === "string" ? vector : { location, body, vector };
};

/** Checks the whole file against the collection's kind and dimension. The first line that is wrong is the answer. */
export const parseImport = (bytes: Uint8Array, dimension: number, kind: SourceKind): ParsedImport => {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return bad(0, "the file is not valid UTF-8");
  }
  const documents: ImportedDocument[] = [];
  const lines = new Map<string, number>();
  const rows = text.split("\n");
  for (const [index, raw] of rows.entries()) {
    const line = index + 1;
    if (raw.trim() === "") continue;
    if (documents.length >= MAX_IMPORT_DOCUMENTS) return bad(line, `the file holds more than ${MAX_IMPORT_DOCUMENTS} documents: import it in parts`);
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (thrown) {
      return bad(line, `not valid JSON (${thrown instanceof Error ? thrown.message : "unreadable"})`);
    }
    if (!isObject(value)) return bad(line, "not a JSON object");
    const extra = unknownKey(value, DOCUMENT_KEYS);
    if (extra !== undefined) return bad(line, `unknown key "${extra}"`);
    const { chunks } = value;
    let given: string | undefined;
    if (value["sha256"] !== undefined) {
      given = typeof value["sha256"] === "string" ? parseSha256(value["sha256"]) : undefined;
      if (given === undefined) return bad(line, '"sha256" must be 64 hex characters');
    }
    if (!Array.isArray(chunks) || chunks.length === 0) return bad(line, '"chunks" must be an array with at least one chunk');
    if (chunks.length > MAX_DOCUMENT_CHUNKS) return bad(line, `"chunks" holds more than ${MAX_DOCUMENT_CHUNKS} chunks`);
    const parsed: ImportedChunk[] = [];
    for (const [at, chunk] of chunks.entries()) {
      const one = parseChunk(chunk, dimension);
      if (typeof one === "string") return bad(line, `chunk ${at + 1}: ${one}`);
      parsed.push(one);
    }
    const sha256 = given ?? documentSha256(parsed);
    // A kind whose version is the hash of what was read takes the document's own when the line gives none.
    const described = describeDocument(kind, kind.versionType === "sha256" && value["version"] === undefined ? { ...value, version: sha256 } : value);
    if (!described.ok) return bad(line, described.error);
    const source = described.value.key;
    if (value["source"] !== undefined && value["source"] !== source)
      return bad(line, `"source" is ${JSON.stringify(String(value["source"]).slice(0, 80))}, and this document's key is ${JSON.stringify(source.slice(0, 80))}: leave "source" out, or give the key`);
    if (source.length > MAX_SOURCE_CHARS) return bad(line, `the key is over ${MAX_SOURCE_CHARS} characters`);
    if (CONTROL.test(source)) return bad(line, "the key holds a control character");
    const before = lines.get(source);
    if (before !== undefined) return bad(line, `${JSON.stringify(source.slice(0, 80))} is the document on line ${before}: each document once per file`);
    lines.set(source, line);
    documents.push({ line, source, described: described.value, sha256, size: Buffer.byteLength(raw, "utf8"), chunks: parsed });
  }
  if (documents.length === 0) return bad(0, "the file holds no document");
  const clash = overlapping(documents.map((d) => ({ described: d.described, at: String(d.line) })));
  if (clash !== undefined) return bad(Number(clash.second.at), `${clash.second.described.key} is valid on days that ${clash.first.described.key} on line ${clash.first.at} is: versions of one reference never overlap`);
  return { ok: true, documents };
};

/** How an imported document's text was read, as stored: a document is passed over only when this and its sha256 are unchanged. */
export const importExtraction = (model: string): string => `import:${model}`;

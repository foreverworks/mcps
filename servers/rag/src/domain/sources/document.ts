import type { Field, FieldType, Meta, MetaValue, SourceKind } from "./kind.js";
import { parseRef } from "./kind.js";

/**
 * The one way a document is described before it is written: every ingest (index_path, import_chunks, the
 * notes follower) hands what it read to `describeDocument`, which checks it against the collection's kind and
 * gives the key it is stored under. Pure.
 */

/** A document as its kind describes it, ready to store. */
export type Described = {
  readonly kind: string;
  readonly ref: string;
  /** What it is stored under: the reference for a `latest` kind, `<ref>@<version>` for an `intervals` kind. */
  readonly key: string;
  readonly version: string;
  readonly meta: Meta;
  readonly validFrom?: string | undefined;
  readonly validTo?: string | undefined;
};

/** What a writer gives: from a frontmatter block, a line of JSONL, or built by the server itself. */
export type DescriptionInput = {
  readonly ref?: unknown;
  readonly version?: unknown;
  readonly meta?: unknown;
  readonly valid_from?: unknown;
  readonly valid_to?: unknown;
};

export type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

const ok = <T>(value: T): Checked<T> => ({ ok: true, value });
const bad = <T>(error: string): Checked<T> => ({ ok: false, error });

export const MAX_TEXT_CHARS = 2000;
export const MAX_LIST_ITEMS = 200;
export const MAX_VERSION_CHARS = 200;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A calendar day as YYYY-MM-DD, or undefined. */
export const asDate = (value: unknown): string | undefined => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return undefined;
  const at = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== value ? undefined : value;
};

/** An instant with its zone (Z or ±hh:mm), as UTC ISO 8601 with milliseconds so that text order is time order; else undefined. */
export const asDatetime = (value: unknown): string | undefined => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return undefined;
  const day = asDate(value.slice(0, 10));
  const at = new Date(value);
  return day === undefined || Number.isNaN(at.getTime()) ? undefined : at.toISOString();
};

const CONTROL = /[\u0000\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

const asText = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" && value.length <= MAX_TEXT_CHARS && !CONTROL.test(value) ? value : undefined);

const TYPE_WORDS: Readonly<Record<FieldType, string>> = {
  string: "a non-empty text",
  "string[]": "a list of non-empty texts",
  enum: "one of its values",
  int: "a whole number",
  date: "a day as YYYY-MM-DD",
  datetime: "an instant in ISO 8601 with its zone, such as 2026-01-31T09:30:00Z",
};

/** One value checked against its field, normalised, or undefined when it does not fit. */
export const fieldValue = (field: Field, value: unknown): MetaValue | undefined => {
  switch (field.type) {
    case "string":
      return asText(value);
    case "string[]": {
      if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) return undefined;
      const items = value.map(asText);
      return items.every((i): i is string => i !== undefined) ? items : undefined;
    }
    case "enum":
      return typeof value === "string" && (field.values ?? []).includes(value) ? value : undefined;
    case "int":
      return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
    case "date":
      return asDate(value);
    case "datetime":
      return asDatetime(value);
  }
};

const fieldWords = (field: Field): string => (field.type === "enum" ? `one of ${(field.values ?? []).join(", ")}` : TYPE_WORDS[field.type]);

/** Metadata checked against the kind's fields: unknown keys refused, required ones present, every value of its type. */
export const checkMeta = (kind: SourceKind, meta: unknown): Checked<Meta> => {
  if (meta === undefined) meta = {};
  if (!isObject(meta)) return bad("meta is an object of fields");
  const out: Record<string, MetaValue> = {};
  for (const [name, value] of Object.entries(meta)) {
    const field = kind.fields[name];
    if (field === undefined) return bad(`meta has "${name}", which a ${kind.name} document does not declare (it declares ${Object.keys(kind.fields).join(", ")})`);
    // A field written as null is a field left out.
    if (value === null) continue;
    const checked = fieldValue(field, value);
    if (checked === undefined) return bad(`meta.${name} is ${fieldWords(field)}`);
    out[name] = checked;
  }
  const missing = Object.entries(kind.fields).find(([name, f]) => f.required && out[name] === undefined);
  if (missing !== undefined) return bad(`meta.${missing[0]} is required for a ${kind.name} document (${fieldWords(missing[1])})`);
  return ok(out);
};

/** A version written as text in the kind's form; a number is taken as its digits. */
const versionOf = (kind: SourceKind, value: unknown): string | undefined => {
  const text = typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
  if (typeof text !== "string" || text.length > MAX_VERSION_CHARS) return undefined;
  switch (kind.versionType) {
    case "sha256":
      return /^[0-9a-f]{64}$/u.test(text) ? text : undefined;
    case "int":
      return /^(?:0|[1-9]\d{0,17})$/u.test(text) ? text : undefined;
    case "date":
      return asDate(text);
    case "datetime":
      return asDatetime(text);
  }
};

const VERSION_WORDS: Readonly<Record<SourceKind["versionType"], string>> = {
  sha256: "64 lowercase hex characters",
  int: "a whole number",
  date: "a day as YYYY-MM-DD",
  datetime: "an instant in ISO 8601 with its zone",
};

/** The key a document of this kind and reference is stored under, for this version. */
export const documentKey = (kind: SourceKind, ref: string, version: string): string => (kind.versioning === "intervals" ? `${ref}@${version}` : ref);

/**
 * A document checked against its collection's kind: the reference parses, the metadata fit the fields and agree
 * with the reference, the version is present (or read from the kind's version field), and an `intervals` kind's
 * document is valid from a day (to a later day, when it ended) while a `latest` kind's has no interval.
 */
export const describeDocument = (kind: SourceKind, input: DescriptionInput): Checked<Described> => {
  if (typeof input.ref !== "string" || input.ref === "") return bad(`ref is required: a reference such as ${kind.reference}`);
  const parsed = parseRef(kind, input.ref);
  if (!parsed.ok) return bad(parsed.error);
  const meta = checkMeta(kind, input.meta);
  if (!meta.ok) return meta;
  const disagreement = kind.agrees?.(parsed.parts, meta.value);
  if (disagreement !== undefined) return bad(`meta disagrees with the reference: ${disagreement}`);
  const fromField = kind.versionField === undefined ? undefined : meta.value[kind.versionField];
  const given = input.version === undefined || input.version === null ? undefined : input.version;
  if (given === undefined && fromField === undefined) return bad(`version is required: ${kind.version}, as ${VERSION_WORDS[kind.versionType]}`);
  const version = versionOf(kind, given ?? fromField);
  if (version === undefined) return bad(`version is ${kind.version}, as ${VERSION_WORDS[kind.versionType]}`);
  if (fromField !== undefined && version !== fromField) return bad(`version ${version} is not meta.${kind.versionField ?? ""} (${String(fromField)}): a ${kind.name} document's version is its ${kind.versionField ?? ""}`);
  const hasFrom = input.valid_from !== undefined && input.valid_from !== null;
  const hasTo = input.valid_to !== undefined && input.valid_to !== null;
  if (kind.versioning === "latest") {
    if (hasFrom || hasTo) return bad(`valid_from and valid_to are for kinds with versions in intervals; a ${kind.name} document has one version at a time`);
    return ok({ kind: kind.name, ref: input.ref, key: documentKey(kind, input.ref, version), version, meta: meta.value });
  }
  const validFrom = asDate(input.valid_from);
  if (validFrom === undefined) return bad(`valid_from is required for a ${kind.name} document: the day its version took effect, as YYYY-MM-DD`);
  const validTo = hasTo ? asDate(input.valid_to) : undefined;
  if (hasTo && validTo === undefined) return bad("valid_to is the day the version stopped being in force, as YYYY-MM-DD, or left out while it is");
  if (validTo !== undefined && validTo <= validFrom) return bad(`valid_to ${validTo} is not after valid_from ${validFrom}`);
  return ok({ kind: kind.name, ref: input.ref, key: documentKey(kind, input.ref, version), version, meta: meta.value, validFrom, ...(validTo === undefined ? {} : { validTo }) });
};

/** Whether two validity intervals share a day; a missing end is open. */
export const overlaps = (a: { readonly validFrom: string; readonly validTo?: string | undefined }, b: { readonly validFrom: string; readonly validTo?: string | undefined }): boolean =>
  (a.validTo === undefined || b.validFrom < a.validTo) && (b.validTo === undefined || a.validFrom < b.validTo);

/**
 * The first pair of versions of one reference whose intervals overlap, among documents written together
 * (a file of lines, a folder of files), each named by where it came from; undefined when none do.
 */
export const overlapping = <T extends { readonly described: Described; readonly at: string }>(items: readonly T[]): { readonly first: T; readonly second: T } | undefined => {
  const byRef = new Map<string, { readonly item: T; readonly validFrom: string; readonly validTo?: string | undefined }[]>();
  for (const item of items) {
    const { validFrom, validTo } = item.described;
    if (validFrom === undefined) continue;
    const seen = byRef.get(item.described.ref) ?? [];
    const clash = seen.find((other) => overlaps(other, { validFrom, validTo }));
    if (clash !== undefined) return { first: clash.item, second: item };
    seen.push({ item, validFrom, validTo });
    byRef.set(item.described.ref, seen);
  }
  return undefined;
};

/** Metadata in a canonical text, so two that hold the same values compare equal whatever their key order. */
export const canonicalMeta = (meta: Meta): string => JSON.stringify(Object.keys(meta).sort().map((k) => [k, meta[k]]));

/** What is stored of a document's description, as the store reads it back. */
export type StoredDescription = {
  readonly source_kind?: string | undefined;
  readonly ref?: string | undefined;
  readonly version?: string | undefined;
  readonly meta: Meta;
  readonly valid_from?: string | undefined;
  readonly valid_to?: string | undefined;
};

/** Whether the stored description is this one: when it is and the text is unchanged, a write only confirms the document. */
export const sameDescription = (stored: StoredDescription, described: Described): boolean =>
  stored.source_kind === described.kind &&
  stored.ref === described.ref &&
  stored.version === described.version &&
  canonicalMeta(stored.meta) === canonicalMeta(described.meta) &&
  stored.valid_from === described.validFrom &&
  stored.valid_to === described.validTo;

/**
 * What a source kind is: the closed set of datasets a collection can hold, each with a reference grammar, a
 * notion of version, the metadata its documents declare and where a reader finds the original. One module per
 * kind beside this one, collected in index.ts; a new dataset is a new module and a test, never a free-form string.
 * Pure: nothing here reads a clock, a file or a database.
 */

export type FieldType = "string" | "string[]" | "enum" | "int" | "date" | "datetime";

export type Field = {
  readonly type: FieldType;
  readonly required: boolean;
  /** The values an `enum` field takes. */
  readonly values?: readonly string[];
};

/** A document's metadata as stored: every value checked against its field (meta.ts), dates and datetimes normalised. */
export type MetaValue = string | number | readonly string[];
export type Meta = Readonly<Record<string, MetaValue>>;

/** Where a reader reads the original: an address, or a tool of another MCP server and its arguments. */
export type Original = { readonly url: string } | { readonly server: string; readonly tool: string; readonly args: Readonly<Record<string, unknown>> };

/** A reference's identity read into its parts, or why it is not one. */
export type Parsed = { readonly ok: true; readonly parts: Readonly<Record<string, string>> } | { readonly ok: false; readonly error: string };

export type SourceKind = {
  readonly name: string;
  /** The reference's form, as errors and the tool descriptions show it (`notes:<layer>/<path>`). */
  readonly reference: string;
  /** Reads the identity, the part of a reference after `<name>:`. */
  readonly parse: (identity: string) => Parsed;
  /** The reference of these parts; `parse` of its identity gives them back. */
  readonly format: (parts: Readonly<Record<string, string>>) => string;
  /** `latest`: one version per reference, stored under the reference. `intervals`: several, each valid from a day to a day, stored under `<ref>@<version>`. */
  readonly versioning: "latest" | "intervals";
  /** What a version is, in words. */
  readonly version: string;
  /** How a version is written: checked as the field type of that name (an `int` version is its digits as text). */
  readonly versionType: "sha256" | "int" | "date" | "datetime";
  /** A field whose value is the version: a document may leave `version` out, and one that gives both must give the same. */
  readonly versionField?: string;
  readonly fields: Readonly<Record<string, Field>>;
  /** The date or datetime field a search that prefers recent documents reads. */
  readonly recency?: string;
  /** Why these metadata do not belong to the reference's parts (a note's `path` that is not the one its reference names), or undefined. */
  readonly agrees?: (parts: Readonly<Record<string, string>>, meta: Meta) => string | undefined;
  readonly original: (parts: Readonly<Record<string, string>>, meta: Meta) => Original | undefined;
  /** How long a document may go without a feeder confirming it before health calls the collection stale. */
  readonly staleAfterDays: number;
  /**
   * The part of a reference that splits a collection into partitions a client sees or not (a note's layer), when
   * the kind has one: `of` reads it from the reference's parts, and `keyPrefix` is what every key of a document in
   * that partition starts with, which is how the store finds them (domain/scope.ts). A kind without one is seen
   * whole by every reader of its collection.
   */
  readonly partition?: {
    readonly name: string;
    readonly of: (parts: Readonly<Record<string, string>>) => string;
    readonly keyPrefix: (value: string) => string;
  };
};

/** A reference is a name, not a text. */
export const MAX_REF_CHARS = 2000;

const CONTROL = /[\u0000-\u001f\u007f]/u;

/** The kind's name and identity of a reference, or why it is not one of this kind's. */
export const parseRef = (kind: SourceKind, ref: string): Parsed => {
  if (ref.length > MAX_REF_CHARS) return { ok: false, error: `a reference is at most ${MAX_REF_CHARS} characters` };
  if (CONTROL.test(ref) || ref !== ref.trim()) return { ok: false, error: "a reference has no control character and no white space at its ends" };
  const prefix = `${kind.name}:`;
  if (!ref.startsWith(prefix)) return { ok: false, error: `${JSON.stringify(ref.slice(0, 80))} is not a ${kind.name} reference: those read ${kind.reference}` };
  const parsed = kind.parse(ref.slice(prefix.length));
  return parsed.ok ? parsed : { ok: false, error: `${JSON.stringify(ref.slice(0, 80))} is not a ${kind.name} reference (${kind.reference}): ${parsed.error}` };
};

/** A path's parts as a reference takes them: relative, none empty, none `.` or `..`. */
export const relativePathProblem = (path: string): string | undefined => {
  if (path === "") return "the path is empty";
  if (path.startsWith("/")) return "the path is relative, without a leading /";
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) return "the path has an empty, . or .. part";
  if (/\s$|^\s/u.test(path)) return "the path has white space at an end";
  return undefined;
};

/** An agreement check: each named field, when present, equals the reference part of the same meaning. */
export const sameAs =
  (pairs: readonly (readonly [field: string, part: (parts: Readonly<Record<string, string>>) => string | number])[]) =>
  (parts: Readonly<Record<string, string>>, meta: Meta): string | undefined => {
    for (const [field, part] of pairs) {
      const value = meta[field];
      if (value !== undefined && value !== part(parts)) return `${field} is ${JSON.stringify(value)} and the reference names ${JSON.stringify(part(parts))}`;
    }
    return undefined;
  };

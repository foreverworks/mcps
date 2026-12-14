import { posix } from "node:path";

import { notFound, type AppError } from "./errors.js";
import { SOURCE_KINDS, sourceKindNamed } from "./sources/index.js";
import { parseRef, type SourceKind } from "./sources/kind.js";

/**
 * What one client may see and change: the collections it reads and writes, the partitions (a notes
 * collection's layers) it sees inside the collections it reads, and whether it administers the server.
 * Pure: the store applies it in its SQL (infra/store.ts), and every store method that reads or writes a
 * collection's data takes one first.
 */

/** Every name, including ones made later, or exactly these. */
export type Grant = { readonly all: true } | { readonly all: false; readonly names: ReadonlySet<string> };

export type Scope = {
  /** The client's name, as the token it called with names it (`stdio` over stdio). */
  readonly client: string;
  readonly read: Grant;
  readonly write: Grant;
  /** The partitions it sees in a collection whose kind has them (domain/sources/kind.ts, `partition`). */
  readonly layers: Grant;
  /** The partitions it may write documents of, in a collection it writes: never more than it sees. */
  readonly writeLayers: Grant;
  /**
   * The folders (absolute, normalised, without a trailing slash) under which a client that is not an
   * administrator may name a file by its path; anywhere else it sends the file's bytes.
   */
  readonly paths: readonly string[];
  /** Makes, copies and drops collections, and sees every client's name in health. */
  readonly admin: boolean;
};

export const ALL: Grant = { all: true };
export const NONE: Grant = { all: false, names: new Set() };

export const grantOf = (names: readonly string[]): Grant => (names.includes("*") ? ALL : { all: false, names: new Set(names) });

export const grants = (grant: Grant, name: string): boolean => grant.all || grant.names.has(name);

/** What both grants give. */
export const intersect = (a: Grant, b: Grant): Grant => (a.all ? b : b.all ? a : { all: false, names: new Set([...a.names].filter((n) => b.names.has(n))) });

/** Both grants together. */
export const union = (a: Grant, b: Grant): Grant => (a.all || b.all ? ALL : { all: false, names: new Set([...a.names, ...b.names]) });

/** What a scope reads: its read grant and, as writing a collection implies reading it, its write grant. */
export const readable = (scope: Scope): Grant => union(scope.read, scope.write);

export const canRead = (scope: Scope, collection: string): boolean => grants(readable(scope), collection);
export const canWrite = (scope: Scope, collection: string): boolean => grants(scope.write, collection);
export const seesLayer = (scope: Scope, layer: string): boolean => grants(scope.layers, layer);
/** Whether the scope may write documents of this partition: it must see it, and its write layers name it. */
export const writesLayer = (scope: Scope, layer: string): boolean => seesLayer(scope, layer) && grants(scope.writeLayers, layer);

/** The scope of a server with no rights file: every caller may do everything, as before rights existed. */
export const unrestricted = (client: string): Scope => ({ client, read: ALL, write: ALL, layers: ALL, writeLayers: ALL, paths: [], admin: true });

/** The scope of a client a rights file does not name: nothing at all. */
export const empty = (client: string): Scope => ({ client, read: NONE, write: NONE, layers: NONE, writeLayers: NONE, paths: [], admin: false });

/** The kinds whose documents are partitioned, so a reader of their collection sees only the partitions its scope does. */
export const PARTITIONED_KINDS: readonly SourceKind[] = SOURCE_KINDS.filter((k) => k.partition !== undefined);

/** The partition a document of this kind belongs to, from its reference; undefined for a kind without partitions or a reference that does not parse. */
export const partitionOf = (kind: SourceKind, ref: string): string | undefined => {
  if (kind.partition === undefined) return undefined;
  const parsed = parseRef(kind, ref);
  return parsed.ok ? kind.partition.of(parsed.parts) : undefined;
};

/**
 * Whether the scope sees a document of this kind and reference: always for a kind without partitions, else
 * when it sees the document's partition (a reference whose partition cannot be read is seen by no partial scope).
 */
export const seesDocument = (scope: Scope, kindName: string | null | undefined, ref: string): boolean => {
  if (scope.layers.all) return true;
  const kind = sourceKindNamed(kindName);
  if (kind?.partition === undefined) return true;
  const partition = partitionOf(kind, ref);
  return partition !== undefined && seesLayer(scope, partition);
};

/**
 * The key prefixes of the partitions a partial scope sees, for every partitioned kind: what a document's key must
 * start with for the scope to see it. Undefined when the scope sees every partition.
 */
export const partitionPrefixes = (scope: Scope, grant: "read" | "write" = "read"): readonly string[] | undefined => {
  const seen = grant === "read" ? scope.layers : intersect(scope.layers, scope.writeLayers);
  if (seen.all) return undefined;
  const layers = [...seen.names].sort();
  return PARTITIONED_KINDS.flatMap((k) => layers.map((layer) => k.partition?.keyPrefix(layer) ?? ""));
};

/**
 * What a call is told about a collection it cannot read: exactly what it is told about one that does not exist,
 * so a name outside its scope reveals nothing.
 */
export const noCollection = (name: string): AppError => notFound(`no collection named "${name}"; create_collection makes one`);

/** What a call is told about a document it cannot see: exactly what it is told about one that is not indexed. */
export const notIndexed = (source: string, collection: string): AppError => notFound(`"${source}" is not indexed in collection "${collection}"; list_sources shows what is`);

/**
 * Why a write to a collection is refused, or undefined when the scope may write it: a collection the scope
 * cannot read is answered as missing; one it reads and may not write is forbidden, as the caller knows it exists.
 */
export const writeRefusal = (scope: Scope, collection: string): AppError | undefined => {
  if (!canRead(scope, collection)) return noCollection(collection);
  if (!canWrite(scope, collection)) return { kind: "forbidden", message: `client "${scope.client}" may read collection "${collection}" but not write it` };
  return undefined;
};

/**
 * Why a write of a document is refused for its partition, or undefined when the scope may write it: a partition
 * it does not see, or one it sees and whose documents its write layers do not let it write.
 */
export const partitionRefusal = (scope: Scope, kindName: string | null | undefined, ref: string): AppError | undefined => {
  const kind = sourceKindNamed(kindName);
  const name = kind?.partition?.name ?? "partition";
  if (!seesDocument(scope, kindName, ref)) return { kind: "forbidden", message: `${ref.slice(0, 200)} belongs to a ${name} that client "${scope.client}" does not see, so it cannot write it` };
  if (scope.writeLayers.all || kind?.partition === undefined) return undefined;
  const partition = partitionOf(kind, ref);
  return partition !== undefined && writesLayer(scope, partition)
    ? undefined
    : { kind: "forbidden", message: `${ref.slice(0, 200)} belongs to a ${name} that client "${scope.client}" may read but not write (write_layers)` };
};

/** A path made absolute from `base` when relative, normalised, without a trailing slash (except / itself). */
export const normalisePath = (path: string, base = "/"): string => {
  const absolute = posix.resolve(base, path);
  return absolute.length > 1 && absolute.endsWith("/") ? absolute.slice(0, -1) : absolute;
};

/** Whether `path` is `prefix` or lies under it, whole path components only: /data/issues holds /data/issues/a, not /data/issues-other. */
export const underPrefix = (prefix: string, path: string): boolean => {
  const rel = posix.relative(prefix, path);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !posix.isAbsolute(rel));
};

/** Whether the scope may name this (absolute, normalised) path: an administrator anywhere, any other client under one of `prefixes` (its own paths by default). */
export const pathGranted = (scope: Scope, path: string, prefixes: readonly string[] = scope.paths): boolean => scope.admin || prefixes.some((p) => underPrefix(p, path));

/** What a client is told when it names a file by a path its rights do not give it: the rule, never what is there. */
export const pathRefusal = (scope: Scope): AppError => ({
  kind: "forbidden",
  message: `client "${scope.client}" may name a file by its path only inside the folders its rights list (paths); send the file's bytes instead (content_base64 with sha256)`,
});

/** Why a call that only an administrator makes is refused, or undefined for one. */
export const adminRefusal = (scope: Scope, tool: string): AppError | undefined =>
  scope.admin ? undefined : { kind: "forbidden", message: `${tool} is for an administrator of this server, and client "${scope.client}" is not one` };

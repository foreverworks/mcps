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
  /** Makes, copies and drops collections, and sees every client's name in health. */
  readonly admin: boolean;
};

export const ALL: Grant = { all: true };
export const NONE: Grant = { all: false, names: new Set() };

export const grantOf = (names: readonly string[]): Grant => (names.includes("*") ? ALL : { all: false, names: new Set(names) });

export const grants = (grant: Grant, name: string): boolean => grant.all || grant.names.has(name);

/** Both grants together. */
export const union = (a: Grant, b: Grant): Grant => (a.all || b.all ? ALL : { all: false, names: new Set([...a.names, ...b.names]) });

/** What a scope reads: its read grant and, as writing a collection implies reading it, its write grant. */
export const readable = (scope: Scope): Grant => union(scope.read, scope.write);

export const canRead = (scope: Scope, collection: string): boolean => grants(readable(scope), collection);
export const canWrite = (scope: Scope, collection: string): boolean => grants(scope.write, collection);
export const seesLayer = (scope: Scope, layer: string): boolean => grants(scope.layers, layer);

/** The scope of a server with no rights file: every caller may do everything, as before rights existed. */
export const unrestricted = (client: string): Scope => ({ client, read: ALL, write: ALL, layers: ALL, admin: true });

/** The scope of a client a rights file does not name: nothing at all. */
export const empty = (client: string): Scope => ({ client, read: NONE, write: NONE, layers: NONE, admin: false });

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
export const partitionPrefixes = (scope: Scope): readonly string[] | undefined => {
  if (scope.layers.all) return undefined;
  const layers = [...scope.layers.names].sort();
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

/** Why a document of a partition the scope does not see is refused from a write, or undefined when it sees it. */
export const partitionRefusal = (scope: Scope, kindName: string | null | undefined, ref: string): AppError | undefined =>
  seesDocument(scope, kindName, ref)
    ? undefined
    : { kind: "forbidden", message: `${ref.slice(0, 200)} belongs to a ${sourceKindNamed(kindName)?.partition?.name ?? "partition"} that client "${scope.client}" does not see, so it cannot write it` };

/** Why a call that only an administrator makes is refused, or undefined for one. */
export const adminRefusal = (scope: Scope, tool: string): AppError | undefined =>
  scope.admin ? undefined : { kind: "forbidden", message: `${tool} is for an administrator of this server, and client "${scope.client}" is not one` };

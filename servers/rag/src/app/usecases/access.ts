import { fail } from "../../domain/errors.js";
import { normalisePath, pathGranted, pathRefusal, type Scope, writeRefusal } from "../../domain/scope.js";
import type { CollectionInfo, Deps } from "../ports.js";
import { findCollection } from "./collections.js";

/**
 * The checks of a write that need nothing but the call's own arguments: run by the tool before the call takes a
 * write slot (mcp/register.ts), so a refused caller never waits in the queue or holds a slot, and again by the
 * use case itself, so a use case called directly is refused the same way.
 */

/**
 * Refuses a file named by a path the scope may not name (domain/scope.ts, pathGranted). The path as given is
 * judged first, made absolute and normalised, without touching the disk: a path outside the client's folders is
 * refused whether or not anything is there, so the refusal tells nothing about other files. Inside them, the path
 * it really resolves to now must be inside them too, so neither `..` nor a link leads out.
 */
export const requirePath = async (deps: Pick<Deps, "sources">, scope: Scope, given: string): Promise<void> => {
  if (scope.admin) return;
  const located = await deps.sources.locate(given);
  if (!pathGranted(scope, located.path)) return fail(pathRefusal(scope));
  if (located.real !== undefined) await requireRealPath(deps, scope, located.real);
};

/** Refuses a file whose real path (as opened, links resolved) lies outside the scope's folders, as written or as they resolve. */
export const requireRealPath = async (deps: Pick<Deps, "sources">, scope: Scope, real: string): Promise<void> => {
  if (scope.admin) return;
  const resolved = await Promise.all(scope.paths.map(async (p) => (await deps.sources.locate(p)).real));
  const prefixes = [...scope.paths, ...resolved.filter((p): p is string => p !== undefined)];
  if (!pathGranted(scope, normalisePath(real), prefixes)) fail(pathRefusal(scope));
};

/** What a write names: its collection, and the files it reads by path or the folder of indexed files it removes. */
export type WriteRequest = {
  readonly collection: string;
  /** Paths of files or folders the call reads from disk (index_path's path, a file argument's path). */
  readonly reads?: readonly (string | undefined)[];
  /** remove_source's path, when it is a path (starts with /): the files once read from there, removed from the index. */
  readonly removes?: string | undefined;
};

/**
 * Whether the scope may make this write, before anything is read, embedded or queued: the collection must be one
 * it reads (else not found, as for one that does not exist) and writes (else forbidden), and every path it names
 * must be one it may name. Returns the collection.
 */
export const writeGate = async (deps: Pick<Deps, "store" | "sources">, scope: Scope, request: WriteRequest): Promise<CollectionInfo> => {
  const collection = await findCollection(deps, scope, request.collection);
  const refused = writeRefusal(scope, collection.name);
  if (refused !== undefined) return fail(refused);
  for (const path of request.reads ?? []) if (path !== undefined) await requirePath(deps, scope, path);
  // An index key, not a file read: judged as written, normalised.
  if (request.removes?.startsWith("/") === true && !pathGranted(scope, normalisePath(request.removes))) return fail(pathRefusal(scope));
  return collection;
};

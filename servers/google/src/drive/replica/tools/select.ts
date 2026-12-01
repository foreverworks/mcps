/**
 * What every replica tool shares: opening the replica for a question, finding
 * a folder or a file in a manifest by path or id, and walking a subtree by
 * ids (the `children` index), never by comparing path strings.
 */
import type { Deps, ReplicaDeps } from "../../app/ports.js";
import { ambiguousError, configError, fail, inputError, notFoundError } from "../../domain/errors.js";
import { splitPath } from "../../domain/path.js";
import type { Freshness, ReplicaView } from "../reader.js";
import type { ManifestEntry } from "../store.js";
import { globMatcher } from "./glob.js";

export const replicaOf = (deps: Deps): ReplicaDeps =>
  deps.replica ?? fail(configError("this server has no Drive replica: DRIVE_REPLICA_ROOT is not set, so there is nothing to read; find_files and list_folder read Drive itself"));

export type Opened = { readonly replica: ReplicaDeps; readonly view: ReplicaView; readonly freshness: Freshness };

/** The replica as a question sees it: the current manifest, or the snapshot of `asOf`, and how fresh that is. */
export const open = async (deps: Deps, asOf = ""): Promise<Opened> => {
  const replica = replicaOf(deps);
  const day = asOf.trim() === "" ? undefined : asOf.trim();
  const view = await replica.store.view(day);
  return { replica, view, freshness: await replica.store.freshness(day) };
};

/** A name a path or a listing can carry: no slash, backslash, NUL or control character, and never "." or "..". */
export const safeSegment = (name: string): string => {
  const cleaned = name.replace(/[\\/\0]/g, "_").replace(/[\u0001-\u001f\u007f]/g, "_").trim();
  return cleaned === "" || cleaned === "." || cleaned === ".." ? "_" : cleaned;
};

const nfc = (text: string): string => text.normalize("NFC");

export const isRootId = (view: ReplicaView, id: string): boolean => id === "root" || id === view.manifest.rootId;

/** A folder or file the caller named: the manifest's entry, or the root (which may have no entry of its own). */
export type Found = { readonly id: string; readonly entry: ManifestEntry | undefined; readonly folder: boolean };

export const foundById = (view: ReplicaView, id: string): Found | undefined => {
  if (isRootId(view, id)) return { id: view.manifest.rootId, entry: view.byId.get(view.manifest.rootId), folder: true };
  const entry = view.byId.get(id);
  return entry === undefined ? undefined : { id: entry.id, entry, folder: entry.folder };
};

/** A path under My Drive, walked name by name through the children of each folder; two items under one name are an error naming both ids. */
export const foundByPath = (view: ReplicaView, path: string): Found | undefined => {
  let here: Found = { id: view.manifest.rootId, entry: view.byId.get(view.manifest.rootId), folder: true };
  const segments = splitPath(path);
  for (const [index, segment] of segments.entries()) {
    if (!here.folder) return undefined;
    const wanted = nfc(segment);
    const matches = (view.children.get(here.id) ?? []).filter((child) => nfc(child.name) === wanted);
    if (matches.length === 0) return undefined;
    if (matches.length > 1) {
      return fail(
        ambiguousError(
          `${matches.length} items answer to ${segments.slice(0, index + 1).join("/")}`,
          matches.map((m) => `${m.id} (${m.mimeType})`),
        ),
      );
    }
    const match = matches[0] as ManifestEntry;
    here = { id: match.id, entry: match, folder: match.folder };
  }
  return here;
};

export type Node = {
  readonly entry: ManifestEntry;
  /** The path under the folder walked, names as Drive has them. */
  readonly rel: string;
  /** The same place as an archive names it: sanitised, and made unique among its siblings. */
  readonly arch: string;
  /** 1 for a child of the folder walked. */
  readonly depth: number;
};

/** Where a name's extension starts, for a suffix to go before it ("a.txt" -> "a (id).txt"). */
const withSuffix = (name: string, suffix: string): string => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`;
};

/** The names of one folder's children, each made unique: every one of two or more alike carries its id. The final name, id included, is a safe segment whatever the manifest holds. */
const uniqueNames = (ids: readonly string[], labels: readonly string[], reserved: ReadonlySet<string>): readonly string[] => {
  const counts = new Map<string, number>();
  for (const name of labels) counts.set(name, (counts.get(name) ?? 0) + 1);
  return labels.map((name, at) => safeSegment((counts.get(name) ?? 0) > 1 || reserved.has(name) ? withSuffix(name, ` (${ids[at] as string})`) : name));
};

export type WalkOptions = {
  readonly maxDepth?: number;
  /** An item's name as an archive holds it; the sanitised name by default. */
  readonly label?: (entry: ManifestEntry) => string;
  /** Names the top level may not use as they are (the archive's own MANIFEST.json). */
  readonly reserved?: ReadonlySet<string>;
};

/** Every item under a folder, depth first in name order, each with the path it has there. A folder that is its own ancestor is entered once. */
export const walk = (view: ReplicaView, folderId: string, { maxDepth = Infinity, label = (e) => safeSegment(e.name), reserved = new Set() }: WalkOptions = {}): readonly Node[] => {
  const out: Node[] = [];
  const visit = (id: string, rel: string, arch: string, depth: number, ancestors: ReadonlySet<string>): void => {
    const children = view.children.get(id) ?? [];
    const names = uniqueNames(children.map((c) => c.id), children.map(label), depth === 1 ? reserved : new Set());
    for (const [at, child] of children.entries()) {
      const childRel = rel === "" ? child.name : `${rel}/${child.name}`;
      const childArch = arch === "" ? (names[at] as string) : `${arch}/${names[at] as string}`;
      out.push({ entry: child, rel: childRel, arch: childArch, depth });
      if (child.folder && depth < maxDepth && !ancestors.has(child.id)) visit(child.id, childRel, childArch, depth + 1, new Set([...ancestors, child.id]));
    }
  };
  visit(folderId, "", "", 1, new Set([folderId]));
  return out;
};

/** Where to look: a folder (or one file) by path or id, a list of ids and paths, narrowed by globs. */
export type Scope = {
  readonly path?: string;
  readonly folderId?: string;
  readonly ids?: readonly string[];
  readonly paths?: readonly string[];
  readonly glob?: readonly string[];
};

export const hasScope = (scope: Scope): boolean =>
  (scope.path ?? "").trim() !== "" || (scope.folderId ?? "").trim() !== "" || (scope.ids?.length ?? 0) > 0 || (scope.paths?.length ?? 0) > 0 || (scope.glob?.length ?? 0) > 0;

/** The folder named by `path` or `folder_id`: the root when both are empty. A file is an error here. */
export const folderOf = (view: ReplicaView, scope: Pick<Scope, "path" | "folderId">): Found => {
  const id = (scope.folderId ?? "").trim();
  const found = id !== "" ? foundById(view, id) : foundByPath(view, scope.path ?? "");
  if (found === undefined) return fail(notFoundError(id !== "" ? `no folder with id ${id.slice(0, 80)} in the replica` : `no "${(scope.path ?? "").slice(0, 120)}" in the replica`));
  if (!found.folder) return fail(inputError(`"${found.entry?.name ?? found.id}" is a file, not a folder`));
  return found;
};

export type Selected = { readonly entry: ManifestEntry; readonly rel: string; readonly arch: string };

export type Selection = {
  readonly files: readonly Selected[];
  /** Ids and paths the replica does not hold. */
  readonly missing: readonly string[];
};

export type SelectOptions = {
  readonly label?: (entry: ManifestEntry) => string;
  readonly reserved?: ReadonlySet<string>;
  /** Archive paths start with the name of each id or path asked for, instead of with a folder's children. */
  readonly wrap?: boolean;
};

/**
 * The files a scope names, once each: a folder expands to everything under it
 * (its glob tested on the path inside the folder), a file stands for itself,
 * and what the replica does not hold is listed as missing.
 */
export const select = (view: ReplicaView, scope: Scope, options: SelectOptions = {}): Selection => {
  const label = options.label ?? ((e: ManifestEntry) => safeSegment(e.name));
  const matches = globMatcher(scope.glob ?? []);
  const explicit = (scope.ids?.length ?? 0) > 0 || (scope.paths?.length ?? 0) > 0;
  const missing: string[] = [];
  const roots: Found[] = [];
  for (const id of scope.ids ?? []) {
    const found = foundById(view, id.trim());
    if (found === undefined) missing.push(id);
    else roots.push(found);
  }
  for (const path of scope.paths ?? []) {
    const found = foundByPath(view, path);
    if (found === undefined) missing.push(path);
    else roots.push(found);
  }
  if (!explicit) roots.push(folderOfOrFile(view, scope));

  const topNames = options.wrap
    ? uniqueNames(
        roots.map((r) => r.id),
        roots.map((r) => (r.entry === undefined ? "My Drive" : label(r.entry))),
        options.reserved ?? new Set(),
      )
    : [];
  const files: Selected[] = [];
  const seen = new Set<string>();
  const add = (selected: Selected): void => {
    if (selected.entry.folder || seen.has(selected.entry.id)) return;
    seen.add(selected.entry.id);
    files.push(selected);
  };
  for (const [at, root] of roots.entries()) {
    const wrapper = options.wrap ? (topNames[at] ?? "_") : "";
    if (!root.folder) {
      const entry = root.entry as ManifestEntry;
      add({ entry, rel: entry.name, arch: options.wrap ? wrapper : (uniqueNames([entry.id], [label(entry)], options.reserved ?? new Set())[0] ?? "_") });
      continue;
    }
    for (const node of walk(view, root.id, { ...(options.label ? { label: options.label } : {}), ...(options.reserved && !options.wrap ? { reserved: options.reserved } : {}) })) {
      if (!node.entry.folder && matches(node.rel)) add({ entry: node.entry, rel: node.rel, arch: wrapper === "" ? node.arch : `${wrapper}/${node.arch}` });
    }
  }
  return { files, missing };
};

/** A scope's one folder or file by `path` or `folder_id`; the root when neither is given. */
const folderOfOrFile = (view: ReplicaView, scope: Scope): Found => {
  const id = (scope.folderId ?? "").trim();
  const found = id !== "" ? foundById(view, id) : foundByPath(view, scope.path ?? "");
  return found ?? fail(notFoundError(id !== "" ? `no item with id ${id.slice(0, 80)} in the replica` : `no "${(scope.path ?? "").slice(0, 120)}" in the replica`));
};

const NOT_OK: Readonly<Record<ManifestEntry["state"], string>> = {
  ok: "",
  excluded: "it sits under a path the replica does not copy",
  too_large: "it is over the replica's size limit",
  export_failed: "Drive would not export it",
  pending: "its content has not arrived yet",
};

/** Why a file's content is not in the replica, in words. */
export const whyNotOk = (entry: ManifestEntry): string => entry.reason ?? NOT_OK[entry.state];

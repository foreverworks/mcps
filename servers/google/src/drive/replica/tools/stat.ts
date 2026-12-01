import type { Deps } from "../../app/ports.js";
import { describe as describeLive } from "../../app/usecases/browse.js";
import { fail, inputError } from "../../domain/errors.js";
import type { ManifestEntry } from "../store.js";
import { foundById, foundByPath, open, replicaOf, whyNotOk } from "./select.js";

export type StatArgs = {
  readonly ids: readonly string[];
  readonly paths: readonly string[];
  readonly live: boolean;
  readonly asOf: string;
};

/** What the replica knows of one item. */
export const statOf = (entry: ManifestEntry) => ({
  id: entry.id,
  path: entry.path,
  name: entry.name,
  mimeType: entry.mimeType,
  md5: entry.md5 ?? null,
  sha256: entry.sha256 ?? null,
  size: entry.size,
  modified: entry.modifiedTime,
  state: entry.state,
  ...(entry.state === "ok" ? {} : { reason: whyNotOk(entry) }),
  ...(entry.object === null ? {} : { object: entry.object }),
  ...(entry.exportFormat === null ? {} : { exportFormat: entry.exportFormat }),
});

/** Size, checksums and state of one or many items: from the replica, or from Drive itself with `live`. */
export const driveStat = async (deps: Deps, args: StatArgs) => {
  if (args.ids.length === 0 && args.paths.length === 0) return fail(inputError("give ids or paths: the items to describe"));
  if (args.live && args.asOf.trim() !== "") return fail(inputError("live reads Drive as it is now, so it cannot be combined with as_of"));
  if (args.live) {
    replicaOf(deps);
    const items = [
      ...(await Promise.all(args.ids.map((id) => describeLive(deps, { fileId: id, path: "" })))),
      ...(await Promise.all(args.paths.map((path) => describeLive(deps, { fileId: "", path })))),
    ];
    return {
      source: "drive",
      note: "read from Drive itself just now, not from the replica",
      items: items.map((e) => ({ id: e.id, name: e.name, mimeType: e.mimeType, md5: e.md5 ?? null, sha256: e.sha256 ?? null, size: e.bytes, modified: e.modified, trashed: e.trashed })),
    };
  }
  const { view, freshness } = await open(deps, args.asOf);
  const items = [
    ...args.ids.map((id) => ({ asked: id, found: foundById(view, id.trim()) })),
    ...args.paths.map((path) => ({ asked: path, found: foundByPath(view, path) })),
  ].map(({ asked, found }) =>
    found?.entry === undefined
      ? { asked, error: found === undefined ? "the replica holds no such item (pass live: true to ask Drive)" : "the root of My Drive has no entry of its own" }
      : statOf(found.entry),
  );
  return { replica: freshness, source: "replica", items };
};

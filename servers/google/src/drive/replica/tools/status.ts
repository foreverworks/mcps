import type { Deps } from "../../app/ports.js";
import { asAppError } from "../../domain/errors.js";
import { replicaOf } from "./select.js";

/** The replica's own report: status.json as written, how fresh that is, the snapshot days on disk and what the manifest holds. */
export const driveReplicaStatus = async (deps: Deps) => {
  const { store } = replicaOf(deps);
  const [status, freshness, snapshots, manifest] = await Promise.all([
    store.status(),
    store.freshness(),
    store.snapshotDays(),
    store.current().then(
      (view) => ({ entries: view.manifest.entries.length, generated_at: view.manifest.generatedAt, cursor_at: view.manifest.cursorAt, root_id: view.manifest.rootId }),
      (thrown: unknown) => (asAppError(thrown)?.kind === "not_found" ? null : Promise.reject(thrown)),
    ),
  ]);
  return {
    replica: freshness,
    status: status ?? null,
    snapshots: { days: snapshots, count: snapshots.length },
    manifest,
    ...(manifest === null ? { note: "no manifest has been published yet: the first sync has not finished a cycle" } : {}),
  };
};

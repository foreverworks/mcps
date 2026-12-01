import { join } from "node:path";

import { envPath } from "@foreverworks/mcp-kit";

import { configError, fail } from "../domain/errors.js";
import { splitPath } from "../domain/path.js";
import { DEFAULT_STATE_DIR } from "./store.js";

/**
 * The replica's settings, every one from the environment (README, "Drive
 * replica"). The sync needs a root; the server needs one only to offer the
 * replica tools, so `replicaRoot` is optional and `replicaConfig` is not.
 */
export type ReplicaConfig = {
  readonly root: string;
  readonly stateDir: string;
  readonly intervalSeconds: number;
  /** My Drive paths, as name lists, whose files' content is not copied. */
  readonly exclude: readonly (readonly string[])[];
  readonly maxFileBytes: number;
  readonly snapshotDays: number;
  readonly concurrency: number;
  readonly staleSeconds: number;
  readonly packMaxBytes: number;
};

const GIB = 1024 ** 3;

const positive = (env: NodeJS.ProcessEnv, name: string, fallback: number): number => {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fail(configError(`${name} must be a whole number above 0, not "${raw.slice(0, 40)}"`));
};

/** DRIVE_REPLICA_EXCLUDE: paths under My Drive, separated by commas or newlines. */
export const excludedPaths = (raw: string | undefined): readonly (readonly string[])[] =>
  (raw ?? "")
    .split(/[,\n]/)
    .map(splitPath)
    .filter((segments) => segments.length > 0);

export const replicaRoot = (env: NodeJS.ProcessEnv = process.env): string | undefined => envPath(env, "DRIVE_REPLICA_ROOT");

export const STALE_SECONDS_DEFAULT = 600;

/** What the server's replica tools need: the root and the two settings they read, with none of the sync's own. */
export type ReplicaServing = Pick<ReplicaConfig, "root" | "staleSeconds" | "packMaxBytes">;

/** The serving settings, or undefined when DRIVE_REPLICA_ROOT is unset (the replica tools then answer that they have no replica). */
export const replicaServing = (env: NodeJS.ProcessEnv = process.env): ReplicaServing | undefined => {
  const root = replicaRoot(env);
  return root === undefined
    ? undefined
    : { root, staleSeconds: positive(env, "DRIVE_REPLICA_STALE_SECONDS", STALE_SECONDS_DEFAULT), packMaxBytes: positive(env, "DRIVE_REPLICA_PACK_MAX_BYTES", GIB) };
};

export const replicaConfig = (env: NodeJS.ProcessEnv = process.env): ReplicaConfig => {
  const root = replicaRoot(env) ?? fail(configError("DRIVE_REPLICA_ROOT is not set: name the directory the replica lives in"));
  return {
    root,
    stateDir: envPath(env, "DRIVE_REPLICA_STATE_DIR") ?? join(root, DEFAULT_STATE_DIR),
    intervalSeconds: positive(env, "DRIVE_REPLICA_INTERVAL_SECONDS", 60),
    exclude: excludedPaths(env["DRIVE_REPLICA_EXCLUDE"]),
    maxFileBytes: positive(env, "DRIVE_REPLICA_MAX_FILE_BYTES", GIB),
    snapshotDays: positive(env, "DRIVE_REPLICA_SNAPSHOT_DAYS", 30),
    concurrency: positive(env, "DRIVE_REPLICA_CONCURRENCY", 4),
    staleSeconds: positive(env, "DRIVE_REPLICA_STALE_SECONDS", STALE_SECONDS_DEFAULT),
    packMaxBytes: positive(env, "DRIVE_REPLICA_PACK_MAX_BYTES", GIB),
  };
};

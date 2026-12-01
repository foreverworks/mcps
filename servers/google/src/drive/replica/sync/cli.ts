/**
 * `drive-replica`: the sync's command line, a mode of the server's own binary
 * (`mcp-google drive-replica ...`), so it shares the server's grant, retry and
 * configuration. The contract (command, variables, exit codes) is in the
 * README's "Drive replica" section; it changes only with a note there.
 *
 *   drive-replica sync --once    one cycle, then exit 0 (done), 1 (failed or files left pending after an error)
 *   drive-replica sync --watch   a cycle every DRIVE_REPLICA_INTERVAL_SECONDS until SIGTERM, then exit 0
 *   drive-replica check          exit 0 fresh, 1 stale or failing, 2 no status yet
 *
 * 2 is a configuration error and 3 another sync holding the writer lock, for both sync modes.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import lockfile from "proper-lockfile";

import { makeRequest } from "../../../infra/httpJson.js";
import { buildGrant } from "../../composition.js";
import { asAppError } from "../../domain/errors.js";
import { replicaConfig, type ReplicaConfig } from "../config.js";
import { openReplica } from "../reader.js";
import { clearTmp } from "./gc.js";
import { getOnly, makeReplicaDrive, makeStreamer } from "./api.js";
import { makeSync } from "./runner.js";

export const EXIT = { ok: 0, failed: 1, config: 2, locked: 3 } as const;

export const LOCK_FILE = ".writer.lock";

const USAGE = "usage: drive-replica sync --once | sync --watch | check";

const log = (line: string): void => {
  console.error(`${new Date().toISOString()} drive-replica: ${line}`);
};

/**
 * The writer lock: one sync per replica, ever. It lives in the replica's root, not in the state
 * directory, so two syncs with different state directories still exclude each other. Released when
 * the process ends, or found stale a minute after it died.
 */
const takeLock = async (config: ReplicaConfig): Promise<(() => Promise<void>) | undefined> => {
  await mkdir(config.root, { recursive: true });
  const file = join(config.root, LOCK_FILE);
  await writeFile(file, "", { flag: "a" });
  return lockfile.lock(file, { stale: 60_000, update: 15_000, retries: 0, onCompromised: (error) => {
    log(`the writer lock was lost (${error.message}); stopping`);
    process.exit(EXIT.locked);
  } }).catch((error: NodeJS.ErrnoException) => (error.code === "ELOCKED" ? undefined : Promise.reject(error)));
};

const check = async (env: NodeJS.ProcessEnv): Promise<number> => {
  const root = env["DRIVE_REPLICA_ROOT"]?.trim();
  if (!root) {
    log("DRIVE_REPLICA_ROOT is not set");
    return EXIT.config;
  }
  const config = replicaConfig(env);
  const replica = openReplica(config.root, { staleSeconds: config.staleSeconds });
  const status = await replica.status().catch(() => undefined);
  if (!status) {
    console.log(JSON.stringify({ ok: false, note: "no readable status.json: the sync has not completed a cycle" }));
    return 2;
  }
  const freshness = await replica.freshness();
  console.log(JSON.stringify({ ...freshness, pending: status.pending, counts: status.counts }));
  return freshness.stale || !status.ok ? EXIT.failed : EXIT.ok;
};

const sync = async (env: NodeJS.ProcessEnv, mode: "--once" | "--watch"): Promise<number> => {
  let config: ReplicaConfig;
  try {
    config = replicaConfig(env);
  } catch (thrown) {
    log(asAppError(thrown)?.message ?? String(thrown));
    return EXIT.config;
  }
  const grant = buildGrant(env);
  if (grant.grant().source === "none") {
    log(grant.grant().detail);
    return EXIT.config;
  }
  const release = await takeLock(config);
  if (!release) {
    log(`another sync holds the writer lock of ${config.root}`);
    return EXIT.locked;
  }
  const stop = new AbortController();
  const onSignal = (): void => {
    log("stopping");
    stop.abort();
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  try {
    await mkdir(config.root, { recursive: true });
    await clearTmp(config.root);
    const drive = makeReplicaDrive(
      getOnly(makeRequest(grant.tokens, { service: "Google Drive", quotaFloorMs: 22_000, timeoutMs: 120_000 })),
      makeStreamer(grant.tokens),
    );
    const runner = makeSync({ drive, config, log });
    if (mode === "--once") {
      const result = await runner.cycle({ signal: stop.signal });
      log(`cycle ${result.ok ? "done" : "failed"}: ${result.status.counts.files} files, ${result.status.pending} pending`);
      return stop.signal.aborted ? EXIT.ok : result.ok && result.status.pending === 0 ? EXIT.ok : EXIT.failed;
    }
    // A long first pull is cut into cycles, so the changes feed is still read every few minutes while it runs.
    const budgetMs = Math.max(5 * config.intervalSeconds, 300) * 1000;
    while (!stop.signal.aborted) {
      const result = await runner.cycle({ budgetMs, signal: stop.signal }).catch((thrown: unknown) => {
        if (!stop.signal.aborted) log(`cycle failed: ${asAppError(thrown)?.message ?? String(thrown)}`);
        return undefined;
      });
      if (result) log(`cycle ${result.ok ? "done" : "failed"}: ${result.status.counts.files} files, ${result.status.pending} pending`);
      if (stop.signal.aborted) break;
      // Straight on while the budget cut a cycle short; otherwise wait the interval.
      const owed = result !== undefined && result.left > 0;
      if (!owed) await new Promise<void>((done) => {
        const timer = setTimeout(done, config.intervalSeconds * 1000);
        stop.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          done();
        }, { once: true });
      });
    }
    return EXIT.ok;
  } finally {
    await clearTmp(config.root).catch(() => undefined);
    await release().catch(() => undefined);
  }
};

export const runReplicaCommand = async (args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> => {
  const [command, flag] = args;
  if (command === "check") return check(env);
  if (command === "sync" && (flag === "--once" || flag === "--watch")) return sync(env, flag);
  console.error(USAGE);
  return EXIT.config;
};

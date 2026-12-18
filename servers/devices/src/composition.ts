import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { envPath, stateDirOf } from "@foreverworks/mcp-kit";

import type { Deps } from "./app/ports.js";
import { DEFAULT_LIMITS, limitsFrom, type DriveLimits } from "./domain/drive.js";
import { makeAdb } from "./infra/adb.js";
import { makeAndroidDrive } from "./infra/android.js";
import { loadCatalog } from "./infra/catalog.js";
import { makeDoor } from "./infra/door.js";
import { makeArtifactFiles, makeOutbox } from "./infra/files.js";
import { makeHosts } from "./infra/hosts.js";
import { makeLocal } from "./infra/local.js";
import { makeMacDrive } from "./infra/mac.js";
import { makeProcess } from "./infra/process.js";
import { makeSsh } from "./infra/ssh.js";
import { makeStore } from "./infra/store.js";

/**
 * The composition root: the only module naming both a port and what
 * implements it. The catalog is read once at startup, so a changed catalog
 * reaches the broker when it restarts. Nothing here can stop the start but one
 * contradiction in the settings (two outbox folders): a catalog that cannot be
 * read, or a limit that is not valid, is every tool's config failure instead.
 */
export const buildDeps = async (env: NodeJS.ProcessEnv = process.env): Promise<Deps> => {
  const stateDir = stateDirOf(env, "devices", "DEVICES_STATE_DIR");
  const box = env["DEVICES_BOX"]?.trim() || hostname();
  const { catalog, note, problem } = await loadCatalog(envPath(env, "DEVICES_CATALOG_FILE"), box);
  const outbox = envPath(env, "DEVICES_OUTBOX_DIR") ?? join(stateDir, "outbox");
  // What a tool hands back by link is read from the server's own outbox: two folders would be a link to nothing.
  const served = envPath(env, "MCP_HTTP_FILES_OUTBOX");
  if (envPath(env, "DEVICES_OUTBOX_DIR") !== undefined && served !== undefined && served !== outbox) {
    throw new Error(`DEVICES_OUTBOX_DIR (${outbox}) and MCP_HTTP_FILES_OUTBOX (${served}) differ: the logs and screenshots run_flow and screenshot save would never be served; set them to one folder, or set only one`);
  }
  const runProcess = makeProcess();
  const limits = limitsOrProblem(env);
  let sequence = 0;
  const drive: Deps["drive"] = {
    limits: limits.limits,
    android: makeAndroidDrive(),
    mac: makeMacDrive(stateDir, runProcess),
    files: makeArtifactFiles(envPath(env, "DEVICES_ARTIFACT_DIR") ?? join(stateDir, "artifacts")),
    outbox: makeOutbox(outbox),
    process: runProcess,
    maestro: env["DEVICES_MAESTRO"]?.trim() || "maestro",
    freePort,
    nextId: (prefix) => `${prefix}-${++sequence}`,
    random: () => randomBytes(12).toString("hex"),
  };
  return {
    catalog,
    ...(note === undefined ? {} : { catalogNote: note }),
    ...(problem === undefined && limits.problem === undefined ? {} : { catalogProblem: [problem, limits.problem].filter((p) => p !== undefined).join("; ") }),
    hosts: makeHosts(makeSsh(stateDir), makeLocal()),
    adb: makeAdb(),
    door: makeDoor(),
    store: makeStore(stateDir),
    drive,
    now: Date.now,
    sleep: (ms) => delay(ms),
    log: (line) => console.error(line),
  };
};

/** The limits the environment sets; one it cannot read is told as every tool's config failure, and the defaults stand meanwhile. */
const limitsOrProblem = (env: NodeJS.ProcessEnv): { readonly limits: DriveLimits; readonly problem?: string } => {
  try {
    return { limits: limitsFrom(env) };
  } catch (e) {
    return { limits: DEFAULT_LIMITS, problem: (e as Error).message };
  }
};

/** A TCP port nothing listens on, found by asking the system for one and giving it back; once more if the system could not bind. */
const freePort = async (): Promise<number> => {
  const ask = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const port = (probe.address() as { port: number }).port;
        probe.close(() => resolve(port));
      });
    });
  return ask().catch(() => ask());
};

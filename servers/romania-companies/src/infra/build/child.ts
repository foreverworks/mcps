import { type ChildProcess, fork } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

import { buildMf, type MfMeta, type MfSheet } from "./mf.js";
import { buildOnrc, type OnrcFiles, type OnrcMeta } from "./onrc.js";

/**
 * A build runs in a child process: it reads gigabytes of CSV and its SQLite
 * statements run for seconds at a time, which would stall every tool call if
 * they ran beside them. The child gets the job as JSON, reports progress as
 * messages, and exits 0 when the file is complete. SQLite's temporary files
 * (index sorts) go to `tmpDir`, beside the database, never to /tmp.
 */

export type BuildJob =
  | { readonly kind: "onrc"; readonly files: OnrcFiles; readonly out: string; readonly meta: OnrcMeta }
  | { readonly kind: "mf"; readonly sheets: readonly MfSheet[]; readonly out: string; readonly meta: MfMeta };

export type BuildRunner = (job: BuildJob, tmpDir: string, progress: (stage: string, rows: number) => void) => Promise<void>;

/** In this process: for tests and small data. */
export const inProcess: BuildRunner = async (job, _tmpDir, progress) => {
  if (job.kind === "onrc") await buildOnrc(job.files, job.out, job.meta, progress);
  else await buildMf(job.sheets, job.out, job.meta, progress);
};

/** In a child process running this same module, compiled or under tsx, started with exactly this environment (plus the temporary directory). */
export const makeChildRunner =
  (env: NodeJS.ProcessEnv): BuildRunner =>
  (job, tmpDir, progress) =>
  new Promise((resolve, reject) => {
    const self = fileURLToPath(import.meta.url);
    const child: ChildProcess = fork(self, ["--build"], {
      env: { ...env, SQLITE_TMPDIR: tmpDir, TMPDIR: tmpDir },
      execArgv: extname(self) === ".ts" ? process.execArgv : [],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    let failure: string | undefined;
    child.on("message", (m: { stage?: string; rows?: number; error?: string }) => {
      if (m.error !== undefined) failure = m.error;
      else if (m.stage !== undefined) progress(m.stage, m.rows ?? 0);
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => (code === 0 ? resolve() : reject(new Error(failure ?? `the build stopped (${signal ?? `exit ${code}`})`))));
    child.send(job);
  });

/** In a child that inherits this process's environment: the server's runner. */
export const inChild: BuildRunner = (job, tmpDir, progress) => makeChildRunner(process.env)(job, tmpDir, progress);

/** The child's side. */
const runChild = (): void => {
  process.once("message", (job: BuildJob) => {
    inProcess(job, "", (stage, rows) => process.send?.({ stage, rows }))
      .then(() => process.exit(0))
      .catch((thrown: unknown) => {
        const tagged = thrown as { error?: { message?: string } };
        process.send?.({ error: tagged.error?.message ?? (thrown instanceof Error ? thrown.message : String(thrown)) }, () => process.exit(1));
      });
  });
};

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--build")) runChild();

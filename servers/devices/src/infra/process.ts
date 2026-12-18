import { spawn } from "node:child_process";
import { constants } from "node:os";

import type { Finished, ProcessOptions, ProcessPort } from "../app/ports.js";

/** What of a program's output is kept: its end, which is where a failure is. */
const KEEP_BYTES = 8 * 1024 * 1024;

/** After a stop signal, how long a program may take to go before it is killed outright. */
const GRACE_MS = 5_000;

/**
 * A program on the broker's machine with no shell, in a process group of its own so that a stop reaches
 * what it started too (Maestro's JVM, ssh's helpers). It ends at its deadline or when `signal` fires:
 * SIGTERM first, SIGKILL after a few seconds. Stdout and stderr are one stream in the order they came,
 * since a flow's log is read as one. Never throws for a non-zero exit; 127 is a program that would not start.
 */
export const makeProcess = (): ProcessPort => (argv: readonly string[], options: ProcessOptions): Promise<Finished> =>
  new Promise((resolve) => {
    const [cmd, ...args] = argv;
    if (cmd === undefined) return resolve({ code: 127, output: "empty command", timedOut: false, cancelled: false, truncated: false });
    if (options.signal?.aborted === true) return resolve({ code: 130, output: "", timedOut: false, cancelled: true, truncated: false });
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      env: { ...(options.inherit === undefined ? process.env : Object.fromEntries(options.inherit.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]])))), ...options.env },
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    const keep = (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      while (size > KEEP_BYTES && chunks.length > 1) {
        size -= chunks.shift()?.length ?? 0;
        truncated = true;
      }
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);

    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let killer: NodeJS.Timeout | undefined;
    const finish = (code: number, note?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killer !== undefined) clearTimeout(killer);
      options.signal?.removeEventListener("abort", onAbort);
      const output = Buffer.concat(chunks).toString("utf8");
      resolve({ code, output: note === undefined ? output : `${output}\n${note}`.trim(), timedOut, cancelled, truncated });
    };
    const signalGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, sig);
      } catch {
        child.kill(sig);
      }
    };
    const stop = () => {
      signalGroup("SIGTERM");
      killer ??= setTimeout(() => {
        signalGroup("SIGKILL");
        // A process that left the group can still hold a pipe: answer anyway.
        setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(timedOut ? 124 : 130);
        }, GRACE_MS).unref();
      }, GRACE_MS);
    };
    const onAbort = () => {
      cancelled = true;
      stop();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (e) => finish(127, e.message));
    child.on("close", (code, signal) => finish(code ?? 128 + (signal === null ? 0 : (constants.signals[signal] ?? 0))));
  });

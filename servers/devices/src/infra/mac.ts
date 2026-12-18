import type { Finished, MacDrivePort, ProcessPort } from "../app/ports.js";
import { fail, hostError } from "../domain/errors.js";
import { makeStateDir, sshOptions } from "./ssh.js";

/**
 * An iOS host driven as the broker's own user over ssh and scp, with the same options as every other ssh
 * call here (no prompt, host keys pinned in the state directory). `run` is cancellable, since a Maestro
 * run on the Mac lasts minutes; a copy that fails is a host failure that says what the program said.
 */
export const makeMacDrive = (stateDir: string, run: ProcessPort): MacDrivePort => {
  const ensure = makeStateDir(stateDir);
  const options = sshOptions(stateDir);
  const copy = async (target: string, from: string, to: string, timeoutMs: number): Promise<void> => {
    await ensure();
    const r: Finished = await run(["scp", "-q", ...options, from, to], { timeoutMs });
    if (r.code !== 0) return fail(hostError(target, `copy failed (exit ${r.code}): ${r.output.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`));
  };
  return {
    run: async (target, command, o) => {
      await ensure();
      return run(["ssh", ...options, target, command], { timeoutMs: o.timeoutMs, ...(o.signal === undefined ? {} : { signal: o.signal }) });
    },
    copyTo: (target, local, remote, timeoutMs) => copy(target, local, `${target}:${remote}`, timeoutMs),
    copyFrom: (target, remote, local, timeoutMs) => copy(target, `${target}:${remote}`, local, timeoutMs),
  };
};

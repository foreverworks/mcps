import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join, normalize, sep } from "node:path";

import { saveToOutbox } from "@foreverworks/mcp-kit";

import type { ArtifactFilesPort, OutboxPort } from "../app/ports.js";
import { LEASE_ID } from "../domain/drive.js";
import { fail, inputError } from "../domain/errors.js";

/** A file of ours inside a lease's folder: a name the broker made (`ar-3.tar.gz`, `up-2.part`, `run-1`), never a path. */
const OWN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * Gives the owner back read, write and search on a folder and everything in it (`chmod -R u+rwX`), going down as it goes: an archive
 * may hold a folder of mode 000, which `rm` cannot enter. Links are never followed.
 */
const makeWritable = async (path: string): Promise<void> => {
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(path, info.mode | 0o700);
    for (const name of await readdir(path)) await makeWritable(join(path, name));
  } else await chmod(path, info.mode | 0o600);
};

/** Deletes a file or folder, whatever modes an unpacked archive gave it; a folder that still will not go is an error to log, not to hide. */
const removeAll = async (path: string): Promise<void> => {
  await rm(path, { recursive: true, force: true }).catch(async (e: NodeJS.ErrnoException) => {
    if (e.code !== "EACCES" && e.code !== "EPERM" && e.code !== "ENOTEMPTY") throw e;
    await makeWritable(path);
    await rm(path, { recursive: true, force: true });
  });
};

const leaseOf = (lease: string): string => (LEASE_ID.test(lease) ? lease : fail(inputError(`not a lease id: ${lease}`)));
const own = (name: string): string => (OWN.test(name) ? name : fail(inputError(`not a file name of the broker's: ${name}`)));

/**
 * What uploads and runs leave on disk: `<root>/<lease>/<file>`, mode 0600 in folders of 0700, the lease id
 * checked and every name one the broker made, so nothing a caller sends can name a path.
 */
export const makeArtifactFiles = (root: string): ArtifactFilesPort => {
  const dir = (lease: string): string => join(root, leaseOf(lease));
  const pathOf = (lease: string, file: string): string => join(dir(lease), own(file));
  return {
    folder: async (lease, sub) => {
      const path = sub === undefined ? dir(lease) : pathOf(lease, sub);
      await mkdir(path, { recursive: true, mode: 0o700 });
      return path;
    },
    pathOf,
    write: async (lease, file, offset, bytes) => {
      await mkdir(dir(lease), { recursive: true, mode: 0o700 });
      const handle = await open(pathOf(lease, file), offset === 0 ? "w" : "r+", 0o600);
      try {
        await handle.write(bytes, 0, bytes.length, offset);
      } finally {
        await handle.close();
      }
    },
    digest: async (lease, file) => {
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of createReadStream(pathOf(lease, file))) {
        hash.update(chunk as Buffer);
        size += (chunk as Buffer).length;
      }
      return { size, sha256: hash.digest("hex") };
    },
    read: (lease, file) => readFile(pathOf(lease, file)),
    rename: (lease, from, to) => rename(pathOf(lease, from), pathOf(lease, to)),
    exists: async (lease, rel) => {
      const base = dir(lease);
      const path = normalize(join(base, rel));
      if (path !== base && !path.startsWith(base + sep)) return false;
      return stat(path).then(
        () => true,
        () => false,
      );
    },
    remove: (lease, sub) => removeAll(sub === undefined ? dir(lease) : pathOf(lease, sub)),
    leases: async () => (await readdir(root).catch(() => [])).filter((n) => LEASE_ID.test(n)),
  };
};

/** Screenshots and logs in the server's outbox, linked in the result of the call that made them (the kit's saveToOutbox). */
export const makeOutbox = (dir: string): OutboxPort => ({ save: (name, bytes) => saveToOutbox(dir, name, bytes) });

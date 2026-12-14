import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Where the cursors live: `$XDG_STATE_HOME/notes`, else `~/.local/state/notes`. */
export const stateDirOf = (env: NodeJS.ProcessEnv): string => join(env["XDG_STATE_HOME"]?.trim() || join(env["HOME"]?.trim() || homedir(), ".local", "state"), "notes");

/**
 * One file for each server, topic, token and include-self choice: what a watcher has seen depends on who it is
 * (the rights of its token) and on whether its own changes are in the stream, so another token, or the same one
 * with `--include-self`, does not share a cursor. Only a hash of the token is mixed in, never the token.
 */
export const cursorFileOf = (dir: string, url: string, topic: string, who: { readonly token?: string; readonly includeSelf?: boolean } = {}): string => {
  const fingerprint = createHash("sha256").update(who.token ?? "").digest("hex").slice(0, 16);
  const key = [url, topic, fingerprint, who.includeSelf === true ? "self" : "others"].join("\u0000");
  return join(dir, `watch-${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`);
};

/** What the file says: the cursor to resume from, or that the one it held is gone and the notes must be read again first. */
export type Saved = { readonly cursor?: number; readonly needsReread: boolean };

export const readSaved = async (file: string): Promise<Saved> => {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { cursor?: unknown; needs_reread?: unknown };
    const cursor = typeof parsed.cursor === "number" && Number.isInteger(parsed.cursor) && parsed.cursor >= 0 ? parsed.cursor : undefined;
    return { ...(cursor === undefined ? {} : { cursor }), needsReread: parsed.needs_reread === true };
  } catch {
    return { needsReread: false };
  }
};

export const readCursor = async (file: string): Promise<number | undefined> => (await readSaved(file)).cursor;

/** Written whole, flushed to disk, then renamed into place: a reader never sees half a file, and a crash does not lose a cursor that was reported saved. */
const replace = async (file: string, value: unknown): Promise<void> => {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
};

/**
 * Keeps a cursor, only ever forward: two watchers of one file, or a late write after a later one, cannot move it
 * back and make changes print twice. `force` is for the one start the person chose (`--since`).
 */
export const writeCursor = async (file: string, cursor: number, note: { readonly url: string; readonly topic: string }, options: { readonly force?: boolean } = {}): Promise<void> => {
  if (options.force !== true) {
    const current = (await readSaved(file)).cursor;
    if (current !== undefined && current >= cursor) return;
  }
  await replace(file, { cursor, topic: note.topic, url: note.url });
};

/** The saved cursor is older than the events the server keeps: a rerun is refused until the person starts from a place they name. */
export const markNeedsReread = async (file: string, note: { readonly url: string; readonly topic: string }): Promise<void> => replace(file, { needs_reread: true, topic: note.topic, url: note.url });

export const clearCursor = async (file: string): Promise<void> => rm(file, { force: true });

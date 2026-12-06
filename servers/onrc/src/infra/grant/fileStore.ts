import { join } from "node:path";

import { withFileLock } from "@foreverworks/mcp-kit";

import { makeSessionFile } from "./sessionFile.js";
import type { SessionStore } from "../grant.js";

/**
 * Where the server keeps the session: `session.json` in the state dir, with a
 * lock that the service and any CLI copy share. This is the one place the
 * grant touches the disk; a caller with no disk (the library) passes a store
 * of its own to `makeGrant` instead.
 */
export const makeFileSessionStore = (stateDir: string): SessionStore => {
  const file = makeSessionFile(join(stateDir, "session.json"));
  return {
    read: file.read,
    write: file.write,
    clear: file.clear,
    locked: (fn) => withFileLock(stateDir, "session.lock", fn, { staleMs: 60_000 }),
  };
};

import { egressFrom, hostAllowed, once, readSecret } from "@foreverworks/mcp-kit";
import pg from "pg";
import { parseIntoClientConfig } from "pg-connection-string";

import { configError, fail } from "../domain/errors.js";

/**
 * The connection pool, made on the first call that needs it (once: a failure
 * is not cached), so the server starts and lists its tools with no database.
 * The URL may leave the password out; it then comes from
 * NOTES_DATABASE_PASSWORD_FILE, a service's credentials directory.
 *
 * The kit's egress list covers fetch only, so a database host is checked
 * against it here, as the other servers that open their own sockets do.
 */
export type Pool = pg.Pool;

const SECRET = { file: "NOTES_DATABASE_PASSWORD_FILE", value: "NOTES_DATABASE_PASSWORD" } as const;

/** The URL taken apart, then the password from the file or variable: pg parses a connection string over the other settings, and a URL with no password then sets it to nothing. */
export const poolConfigOf = (url: string, password: string | undefined): pg.PoolConfig => ({
  ...parseIntoClientConfig(url),
  ...(password === undefined ? {} : { password }),
  max: 4,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  application_name: "mcp-notes",
});

/** The connection settings, checked and with the password read: once, a failure is not cached. */
const settingsOf = (env: NodeJS.ProcessEnv): (() => Promise<pg.PoolConfig>) =>
  once(async () => {
    const url = env["NOTES_DATABASE_URL"]?.trim();
    if (!url) return fail(configError("NOTES_DATABASE_URL is not set: a postgresql:// URL of the database that holds the notes", "NOTES_DATABASE_URL"));
    let host: string;
    try {
      host = new URL(url).hostname.replace(/^\[|\]$/gu, "") || "localhost";
    } catch {
      return fail(configError("NOTES_DATABASE_URL is not a URL", "NOTES_DATABASE_URL"));
    }
    const allowed = egressFrom(env);
    if (allowed !== undefined && !hostAllowed(host, allowed)) return fail(configError(`the database host ${host} is not in MCP_EGRESS_ALLOW`, "MCP_EGRESS_ALLOW"));
    const password = await readSecret(env, SECRET, (message) => fail(configError(message, SECRET.file)));
    return poolConfigOf(url, password);
  });

export const makePool = (env: NodeJS.ProcessEnv): (() => Promise<Pool>) => {
  const settings = settingsOf(env);
  return once(async () => {
    const pool = new pg.Pool(await settings());
    // An idle client whose server went away emits here; without a listener that would end the process.
    pool.on("error", (error) => console.error("notes: idle database connection failed:", error.message));
    return pool;
  });
};

/**
 * A connection of its own, outside the pool, for waiting on the database's notifications (LISTEN holds a
 * connection for as long as it lasts). It is made, and connected, each time it is asked for.
 */
export const makeListener = (env: NodeJS.ProcessEnv): (() => Promise<pg.Client>) => {
  const settings = settingsOf(env);
  return async () => {
    const { max: _max, idleTimeoutMillis: _idle, ...rest } = await settings();
    const client = new pg.Client({ ...rest, application_name: "mcp-notes-feed", keepAlive: true });
    await client.connect();
    return client;
  };
};

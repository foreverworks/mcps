import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import type { SqlPort, Source } from "./port.js";

/** The alias each source's file is attached under. */
export const ALIAS: Readonly<Record<Source, string>> = { onrc: "o", mf: "mf" };

/** The connection that attaches the register as `o` and the statements as `mf`. Synchronous underneath; the port is async so the callers need not know. */
export const nodeSql = (db: () => DatabaseSync): SqlPort => ({
  all: async <T>(sql: string, params: readonly SQLInputValue[] = []) => db().prepare(sql).all(...params) as T[],
  get: async <T>(sql: string, params: readonly SQLInputValue[] = []) => db().prepare(sql).get(...params) as T | undefined,
  table: (source, name) => `${ALIAS[source]}.${name}`,
});

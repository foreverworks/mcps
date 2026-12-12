import { d1TableName, type SqlPort, type SqlValue } from "./port.js";

/**
 * The part of a D1 database binding the adapter uses (Cloudflare's own
 * `D1Database` satisfies it): one statement at a time, parameters bound by
 * position. D1 has no ATTACH, so every table of both sources lives in the one
 * database, unprefixed.
 */
export type D1Like = {
  prepare(sql: string): D1Statement;
};

export type D1Statement = {
  bind(...values: SqlValue[]): D1Statement;
  all<T = unknown>(): Promise<{ readonly results: T[] }>;
  first<T = unknown>(): Promise<T | null>;
};

export const d1Sql = (d1: D1Like): SqlPort => {
  const bound = (sql: string, params: readonly SqlValue[]): D1Statement => (params.length === 0 ? d1.prepare(sql) : d1.prepare(sql).bind(...params));
  return {
    all: async <T>(sql: string, params: readonly SqlValue[] = []) => (await bound(sql, params).all<T>()).results,
    get: async <T>(sql: string, params: readonly SqlValue[] = []) => (await bound(sql, params).first<T>()) ?? undefined,
    table: d1TableName,
  };
};

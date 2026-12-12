/**
 * What the registry needs of a database: two reads, and the name a table goes
 * by. The server reads two SQLite files attached side by side (`o` and `mf`);
 * on Cloudflare the same tables live in one D1 database. Each adapter says
 * which, and the queries are written once, over `table`.
 */

/** A value a query binds: D1 takes these and nothing else. */
export type SqlValue = string | number | null;

/** The two open-data sources, each a file of its own on disk and a set of tables in D1. */
export type Source = "onrc" | "mf";

export type SqlPort = {
  /** Every row the statement returns. */
  readonly all: <T>(sql: string, params?: readonly SqlValue[]) => Promise<T[]>;
  /** The first row, or undefined. */
  readonly get: <T>(sql: string, params?: readonly SqlValue[]) => Promise<T | undefined>;
  /** How a table of a source is written in a statement: `o.firms` on the attached files, `firms` in D1. */
  readonly table: (source: Source, name: string) => string;
};

/** The tables both sources call `meta` are `onrc_meta` and `mf_meta` in one database. */
export const d1TableName = (source: Source, name: string): string => (name === "meta" ? `${source}_meta` : name);

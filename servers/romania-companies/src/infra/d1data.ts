import type { DataPort, SourceStatus } from "../app/ports.js";
import type { SqlPort, Source } from "./sql/port.js";

type Status = { readonly onrc: SourceStatus; readonly mf: SourceStatus };

/**
 * The open data as one D1 database a build job filled and checked before
 * pointing a Worker at it: nothing is downloaded, built or refreshed here, and
 * both sources are always there. Each source's meta table says what it was
 * built from; it is read once, since a database is replaced as a whole, never
 * edited under a reader.
 */
export const makeD1Data = (sql: SqlPort): DataPort => {
  const metaOf = async (source: Source): Promise<SourceStatus> => {
    const rows = await sql.all<{ key: string; value: string }>(`SELECT key, value FROM ${sql.table(source, "meta")}`);
    return { loaded: true, meta: Object.fromEntries(rows.map((r) => [r.key, r.value])) };
  };
  let status: Promise<Status> | undefined;
  return {
    start: () => undefined,
    refreshNow: async () => undefined,
    has: () => true,
    status: () => {
      const read = (status ??= Promise.all([metaOf("onrc"), metaOf("mf")]).then(([onrc, mf]) => ({ onrc, mf })));
      // A failed read is tried again at the next call, not kept.
      read.catch(() => {
        if (status === read) status = undefined;
      });
      return read;
    },
    stop: () => undefined,
    sql,
  };
};

import type { DatabaseSync } from "node:sqlite";

/** How far a build got: a stage and the rows read in it. */
export type Progress = (stage: string, rows: number) => void;

const BATCH = 50_000;

/** Runs `each` on every item, committing every 50,000 rows; returns how many it saw. */
export const inBatches = async <T>(db: DatabaseSync, items: AsyncIterable<T>, each: (item: T) => void, progress: (rows: number) => void): Promise<number> => {
  let n = 0;
  db.exec("BEGIN");
  try {
    for await (const item of items) {
      each(item);
      n++;
      if (n % BATCH === 0) {
        db.exec("COMMIT");
        progress(n);
        db.exec("BEGIN");
      }
    }
    db.exec("COMMIT");
  } catch (thrown) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw thrown;
  }
  progress(n);
  return n;
};

import type { WriteSlots } from "./ports.js";

/** Write calls that run at once when RAG_WRITE_CONCURRENCY does not say. */
export const DEFAULT_WRITE_CONCURRENCY = 2;

/**
 * At most `limit` write calls at once, server-wide; the others wait in the order they came. The database pool
 * has four connections, and a write holds one for the length of each document's transaction: with two writes at
 * most, searches always find connections free, and never wait in this queue, which only writes pass through.
 */
export const makeWriteSlots = (limit: number): WriteSlots => {
  let running = 0;
  const waiting: (() => void)[] = [];
  const release = (): void => {
    const next = waiting.shift();
    if (next === undefined) running -= 1;
    else next();
  };
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running < limit) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      release();
    }
  };
};

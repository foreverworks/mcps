import { describe, expect, it } from "vitest";

import type { Pool } from "../src/infra/database.js";
import { inTransaction } from "../src/infra/store.js";

/** A pool of one connection that records how it was given back. */
const fakePool = (failOn: string | undefined) => {
  const released: unknown[] = [];
  const client = {
    query: async (sql: string) => {
      if (sql === failOn) throw new Error(`${sql} failed`);
      return { rows: [] };
    },
    release: (error?: unknown) => void released.push(error),
  };
  return { pool: { connect: async () => client } as unknown as Pool, released };
};

describe("a transaction", () => {
  it("gives its connection back to the pool when it commits, and when it rolls back cleanly", async () => {
    const ok = fakePool(undefined);
    expect(await inTransaction(ok.pool, async () => 7, "LOCK")).toBe(7);
    expect(ok.released).toEqual([undefined]);
    const failed = fakePool(undefined);
    await expect(inTransaction(failed.pool, async () => Promise.reject(new Error("boom")), "LOCK")).rejects.toThrow("boom");
    expect(failed.released).toEqual([undefined]);
  });

  it("closes the connection, instead of pooling it, when the rollback itself fails, and still raises the first error", async () => {
    const broken = fakePool("ROLLBACK");
    await expect(inTransaction(broken.pool, async () => Promise.reject(new Error("boom")), "LOCK")).rejects.toThrow("boom");
    expect(broken.released).toHaveLength(1);
    expect(broken.released[0]).toBeInstanceOf(Error);
  });
});

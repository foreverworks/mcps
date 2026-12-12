/**
 * What the Worker smoke (scripts/workers-smoke.ts) puts in place before it
 * runs romania-companies: the test fixtures' invented companies, built by the
 * server's own build and exported as SQL as the scheduled job exports them,
 * imported into the database bound as MCP_DB_GREEN, and the pointer that
 * names it in the bucket. MCP_DB_BLUE stays empty, as the idle slot does.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { exportD1 } from "../src/infra/export/d1.js";
import { cleanup, connected, NOW } from "../test/harness.js";

export type Seed = { readonly r2: Readonly<Record<string, Uint8Array>>; readonly d1: Readonly<Record<string, string>> };

export const seed = async (): Promise<Seed> => {
  const node = await connected();
  const out = mkdtempSync(join(tmpdir(), "romania-companies-seed-"));
  try {
    await node.settle();
    const pointer = await exportD1({ onrc: join(node.stateDir, "onrc.sqlite"), mf: join(node.stateDir, "mf.sqlite"), out, now: () => new Date(NOW) });
    const sql = ["reset.sql", ...pointer.files.map((f) => f.name)].map((file) => readFileSync(join(out, file), "utf8").trimEnd()).join("\n");
    const live = { ...pointer, binding: "MCP_DB_GREEN" };
    return { r2: { "romania-companies/current.json": new TextEncoder().encode(JSON.stringify(live)) }, d1: { MCP_DB_GREEN: `${sql}\n` } };
  } finally {
    rmSync(out, { recursive: true, force: true });
    cleanup();
  }
};

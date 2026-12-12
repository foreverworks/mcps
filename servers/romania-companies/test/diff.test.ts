/**
 * The update that writes only what changed, proved on Miniflare's D1: a
 * database loaded with one build and brought to the next by a diff holds
 * exactly what a database loaded whole with the next build holds, and answers
 * every search the same. Also when the diff is applied twice, and when an
 * update stopped halfway and the next run starts from either build.
 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { findPeople, searchCompanies } from "../src/app/usecases/companies.js";
import type { Deps } from "../src/app/ports.js";
import { makeD1Data } from "../src/infra/d1data.js";
import { type D1Pointer, exportD1 } from "../src/infra/export/d1.js";
import { diffD1, type DiffPointer } from "../src/infra/export/diff.js";
import { type Files, stabilize } from "../src/infra/export/stable.js";
import { makeRegistry } from "../src/infra/registry.js";
import { d1Sql, type D1Like } from "../src/infra/sql/d1.js";
import { cleanup, connected } from "./harness.js";

const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "romania-companies-diff-"));
  dirs.push(d);
  return d;
};
const files = (dir: string): Files => ({ onrc: join(dir, "onrc.sqlite"), mf: join(dir, "mf.sqlite") });

type Written = { rows: number };
/** Applies files the way D1's import does, statement by statement, and counts the rows D1 says it wrote. */
const apply = async (db: D1Like, dir: string, names: readonly string[], written: Written = { rows: 0 }, upTo = Infinity): Promise<Written> => {
  let n = 0;
  for (const file of names) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (line.trim() === "") continue;
      if (n++ >= upTo) return written;
      const r = (await db.prepare(line).run()) as { meta?: { rows_written?: number } };
      written.rows += r.meta?.rows_written ?? 0;
    }
  }
  return written;
};
const full = async (db: D1Like, state: string): Promise<D1Pointer> => {
  const out = scratch();
  const p = await exportD1({ ...files(state), out, maxFileBytes: 200_000 });
  await apply(db, out, ["reset.sql", ...p.files.map((f) => f.name)]);
  return p;
};
const diff = async (next: string, previous: readonly string[]): Promise<{ out: string; pointer: DiffPointer }> => {
  const out = scratch();
  return { out, pointer: await diffD1({ next: files(next), previous: previous.map(files), out, maxFileBytes: 50_000 }) };
};
const statementsOf = (out: string, p: D1Pointer): number => p.files.reduce((n, f) => n + readFileSync(join(out, f.name), "utf8").split("\n").filter((l) => l.trim() !== "").length, 0);

/** Every ordinary table, whole, in key order; the full-text tables by what each word finds. */
const contents = async (db: D1Like, p: D1Pointer): Promise<Record<string, unknown>> => {
  const out: Record<string, unknown> = {};
  for (const table of Object.keys(p.counts)) {
    const rowid = table === "branches" ? "rowid AS _rowid, " : "";
    out[table] = (await db.prepare(`SELECT ${rowid}* FROM "${table}"`).all()).results.map((r) => JSON.stringify(r)).sort();
  }
  for (const [fts, of] of [["firm_names", "firms"], ["people_names", "people"]] as const) {
    const names = (await db.prepare(`SELECT id, name FROM ${of} ORDER BY id`).all<{ id: number; name: string }>()).results;
    const words = [...new Set(names.flatMap((r) => r.name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2)))].sort();
    const found: Record<string, number[]> = {};
    for (const w of words) found[w] = (await db.prepare(`SELECT rowid AS id FROM ${fts} WHERE ${fts} MATCH ? ORDER BY rowid`).bind(`"${w}"`).all<{ id: number }>()).results.map((r) => r.id);
    out[fts] = found;
  }
  return out;
};

let node: Awaited<ReturnType<typeof connected>>;
let mf: Miniflare;
let built1: string;
let built2: string;
let s1: string;
let s2: string;

/**
 * A month later, as the build would see it: every id renumbered (the files
 * list the companies in another order), and a company renamed, one struck off
 * the list, one new, a status, an activity, a person and a branch changed, a
 * statement corrected and one added.
 */
const nextMonth = (from: string, to: string): void => {
  copyFileSync(join(from, "onrc.sqlite"), join(to, "onrc.sqlite"));
  copyFileSync(join(from, "mf.sqlite"), join(to, "mf.sqlite"));
  const o = new DatabaseSync(join(to, "onrc.sqlite"));
  o.exec(`
    UPDATE firms SET id = -id; UPDATE firms SET id = 100000 + id;
    UPDATE caen_firm SET firm = 100000 - firm;
    UPDATE people SET id = -id; UPDATE people SET id = 100000 + id;
    UPDATE firms SET name = 'BRUTĂRIA RĂSĂRIT SRL' WHERE name = 'BRUTĂRIA ZORILE SRL';
    DELETE FROM caen_firm WHERE firm = (SELECT id FROM firms WHERE deregistered = 1 ORDER BY id LIMIT 1);
    DELETE FROM firms WHERE id = (SELECT id FROM firms WHERE deregistered = 1 ORDER BY id LIMIT 1);
    INSERT INTO firms (id, name, cui, reg, reg_key, form, county, locality, county_f, locality_f, deregistered, activities)
      VALUES (100500, 'CONSTRUCȚII NOI DEMO SRL', 99999901, 'J12/9999/2026', 'J12/9999/2026', 'SRL', 'CLUJ', 'CLUJ-NAPOCA', 'cluj', 'cluj-napoca', 0, '4120:2');
    INSERT INTO caen_firm (caen, firm) VALUES ('4120', 100500);
    UPDATE firms SET statuses = coalesce(statuses || ',', '') || '1084', deregistered = 1 WHERE id = (SELECT max(id) FROM firms WHERE deregistered = 0 AND id < 100500);
    INSERT OR IGNORE INTO caen_firm (caen, firm) SELECT '6201', min(id) FROM firms;
    UPDATE people SET role = 'LICHIDATOR' WHERE id = (SELECT min(id) FROM people);
    INSERT INTO people (id, reg_key, name, role, family) VALUES (100700, 'J12/9999/2026', 'NOUESCU MARIA', 'ADMINISTRATOR', 0);
    UPDATE branches SET country = 'AT' WHERE rowid = (SELECT min(rowid) FROM branches);
    UPDATE meta SET value = value || '-next' WHERE key IN ('fingerprint', 'dataset');
  `);
  o.close();
  const m = new DatabaseSync(join(to, "mf.sqlite"));
  m.exec(`
    UPDATE statements SET caen = '4120' WHERE (cui, year, kind) = (SELECT cui, year, kind FROM statements ORDER BY cui, year, kind LIMIT 1);
    INSERT INTO statements (cui, year, kind, caen, vals) SELECT cui, 2026, kind, caen, vals FROM statements ORDER BY cui, year DESC LIMIT 1;
    UPDATE meta SET value = value || '-next' WHERE key = 'fingerprint';
  `);
  m.close();
};

beforeAll(async () => {
  node = await connected();
  built1 = node.stateDir;
  built2 = scratch();
  nextMonth(built1, built2);
  s1 = scratch();
  s2 = scratch();
  await stabilize(files(built1), [], files(s1));
  await stabilize(files(built2), [files(s1)], files(s2));
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default { fetch() { return new Response('ok'); } }", d1Databases: { A: "a", B: "b", C: "c" } }));
}, 180_000);

afterAll(async () => {
  await mf?.dispose();
  cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const db = async (name: "A" | "B" | "C"): Promise<D1Like> => (await mf.getD1Database(name)) as unknown as D1Like;
const depsOf = (d: D1Like): { deps: Deps; registry: ReturnType<typeof makeRegistry> } => {
  const data = makeD1Data(d1Sql(d));
  return { deps: { data, anaf: node.deps.anaf, now: node.deps.now, timeZone: node.deps.timeZone }, registry: makeRegistry(data) };
};

describe("stable ids", () => {
  it("keep each company's and person's id from the previous build, and give new rows ids above every old one", () => {
    const [a, b] = [new DatabaseSync(files(s1).onrc), new DatabaseSync(files(s2).onrc)];
    try {
      const before = new Map((a.prepare("SELECT reg_key, id FROM firms").all() as { reg_key: string; id: number }[]).map((r) => [r.reg_key, r.id]));
      const after = b.prepare("SELECT reg_key, id FROM firms").all() as { reg_key: string; id: number }[];
      const max = Math.max(...before.values());
      for (const r of after) {
        if (before.has(r.reg_key)) expect(r.id, r.reg_key).toBe(before.get(r.reg_key));
        else expect(r.id).toBeGreaterThan(max);
      }
      const activities = b.prepare("SELECT count(*) AS n FROM caen_firm c JOIN firms f ON f.id = c.firm WHERE f.reg_key = 'J12/9999/2026' AND c.caen = '4120'").get() as { n: number };
      expect(activities.n).toBe(1);
    } finally {
      a.close();
      b.close();
    }
  });
});

describe("a diff", () => {
  let expected: Record<string, unknown>;
  let fullPointer: D1Pointer;
  let written: number;
  let out: string;
  let pointer: DiffPointer;

  beforeAll(async () => {
    const whole = await db("B");
    fullPointer = await full(whole, s2);
    expected = await contents(whole, fullPointer);
    const a = await db("A");
    await full(a, s1);
    ({ out, pointer } = await diff(s2, [s1]));
    written = (await apply(a, out, pointer.files.map((f) => f.name))).rows;
  }, 180_000);

  it("brings a database that holds the previous build to exactly what a full load of the next holds", async () => {
    expect(pointer.mode).toBe("diff");
    expect(pointer.counts).toEqual(fullPointer.counts);
    expect(pointer.probes).toEqual(fullPointer.probes);
    expect(await contents(await db("A"), pointer)).toEqual(expected);
  });

  it("writes only the rows that changed", () => {
    expect(pointer.changes["firms"]).toEqual({ deleted: 1, updated: 2, inserted: 1 });
    expect(pointer.changes["people"]).toEqual({ deleted: 1, updated: 0, inserted: 2 });
    expect(pointer.changes["branches"]).toEqual({ deleted: 1, updated: 0, inserted: 1 });
    expect(pointer.changes["statements"]).toEqual({ deleted: 0, updated: 1, inserted: 1 });
    expect(pointer.changes["status_names"]).toEqual({ deleted: 0, updated: 0, inserted: 0 });
    const total = Object.values(fullPointer.counts).reduce((n, c) => n + c, 0);
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThan(total / 5);
  });

  it("answers searches as the full load does, the old name gone and the new one found", async () => {
    const [a, b] = [depsOf(await db("A")), depsOf(await db("B"))];
    for (const args of [{ name: "brutaria" }, { name: "rasarit" }, { name: "zorile" }, { name: "constructii noi" }, { caen: "4120" }, { caen: "6201", activity: "authorised" as const }, { county: "cluj", include_deregistered: true }]) {
      const full = { activity: "main" as const, include_deregistered: false, limit: 50, offset: 0, ...args };
      expect(await searchCompanies(a.deps, a.registry, full), JSON.stringify(args)).toEqual(await searchCompanies(b.deps, b.registry, full));
    }
    for (const name of ["nouescu maria", "popescu"]) expect(await findPeople(a.deps, a.registry, { name, limit: 50, offset: 0 })).toEqual(await findPeople(b.deps, b.registry, { name, limit: 50, offset: 0 }));
    expect((await searchCompanies(a.deps, a.registry, { name: "zorile", activity: "main", include_deregistered: true, limit: 5, offset: 0 })).companies).toHaveLength(0);
  });

  it("changes nothing when applied again", async () => {
    const a = await db("A");
    await apply(a, out, pointer.files.map((f) => f.name));
    expect(await contents(a, pointer)).toEqual(expected);
  });

  it("finishes an update that stopped halfway, whichever build the next run brings", async () => {
    const c = await db("C");
    await full(c, s1);
    await apply(c, out, pointer.files.map((f) => f.name), { rows: 0 }, Math.floor(statementsOf(out, pointer) / 2));
    // The next run finds the old build again (the change was withdrawn): it must undo the half that was applied.
    const s3 = scratch();
    await stabilize(files(built1), [files(s2), files(s1)], files(s3));
    const back = await diff(s3, [s1, s2]);
    await apply(c, back.out, back.pointer.files.map((f) => f.name));
    const whole = await db("B");
    const p3 = await full(whole, s3);
    expect(await contents(c, back.pointer)).toEqual(await contents(whole, p3));
  });
});

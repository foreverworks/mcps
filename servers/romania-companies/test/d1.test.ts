/**
 * The D1 side, proved on a real D1 engine (Miniflare's, which is workerd's own
 * SQLite): the fixtures are built by the server's own build, exported as SQL,
 * imported into a D1 database, and every use case answers the same from D1 as
 * from the two attached files.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { company, financials, findCaen, findPeople, health, searchCompanies } from "../src/app/usecases/companies.js";
import type { Deps } from "../src/app/ports.js";
import { makeD1Data } from "../src/infra/d1data.js";
import { buildExport } from "../src/infra/export/build.js";
import { type D1Pointer, exportD1 } from "../src/infra/export/d1.js";
import { makeRegistry } from "../src/infra/registry.js";
import { d1Sql, type D1Like } from "../src/infra/sql/d1.js";
import { makeCatalogue } from "../src/infra/catalogue.js";
import { inProcess } from "../src/infra/build/child.js";
import { cleanup, connected, CKAN_MF, CKAN_ONRC, FILE_OF, FIXTURES, NOW } from "./harness.js";
import { copyFile } from "node:fs/promises";

type Connected = Awaited<ReturnType<typeof connected>>;

const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "romania-companies-d1-"));
  dirs.push(d);
  return d;
};

/** Applies an export the way D1's import does: file by file, statement by statement, no transaction. */
const apply = async (db: D1Like, dir: string, pointer: D1Pointer): Promise<void> => {
  for (const file of ["reset.sql", ...pointer.files.map((f) => f.name)]) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) if (line.trim() !== "") await db.prepare(line).all();
  }
};

let node: Connected;
let mf: Miniflare;
let db: D1Like;
let out: string;
let pointer: D1Pointer;
let d1: Deps;
let d1Registry: ReturnType<typeof makeRegistry>;

beforeAll(async () => {
  node = await connected();
  out = scratch();
  pointer = await exportD1({ onrc: join(node.stateDir, "onrc.sqlite"), mf: join(node.stateDir, "mf.sqlite"), out, maxFileBytes: 60_000, now: () => new Date(NOW) });
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default { fetch() { return new Response('ok'); } }", d1Databases: { DB: "companies" } }));
  db = (await mf.getD1Database("DB")) as unknown as D1Like;
  await apply(db, out, pointer);
  const data = makeD1Data(d1Sql(db));
  d1 = { data, anaf: node.deps.anaf, now: node.deps.now, timeZone: node.deps.timeZone };
  d1Registry = makeRegistry(data);
}, 120_000);

afterAll(async () => {
  await mf?.dispose();
  cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("the export", () => {
  it("is plain SQL in numbered files, one statement a line, none over the limit, with no transaction", () => {
    expect(pointer.format).toBe("romania-companies/1");
    expect(pointer.files.map((f) => f.name)).toEqual(expect.arrayContaining(["schema.sql", "data-0001.sql", "data-0002.sql", "indexes.sql"]));
    expect(readdirSync(out).sort()).toEqual([...pointer.files.map((f) => f.name), "pointer.json", "reset.sql"].sort());
    for (const f of pointer.files) {
      const text = readFileSync(join(out, f.name), "utf8");
      expect(f.bytes).toBe(Buffer.byteLength(text));
      for (const line of text.split("\n")) {
        expect(Buffer.byteLength(line)).toBeLessThan(90_000);
        expect(line).not.toMatch(/^(BEGIN|COMMIT|ROLLBACK)/i);
      }
      if (f.name.startsWith("data-")) expect(f.bytes).toBeLessThanOrEqual(60_000);
    }
    expect(readFileSync(join(out, "schema.sql"), "utf8")).not.toMatch(/CREATE INDEX/);
    expect(readFileSync(join(out, "schema.sql"), "utf8")).toContain("CREATE TABLE onrc_meta ");
    expect(readFileSync(join(out, "indexes.sql"), "utf8")).toMatch(/CREATE INDEX firms_reg_key ON firms/);
  });

  it("names the fingerprints and the exact row count of every ordinary table", async () => {
    expect(pointer.source.onrc["fingerprint"]).toBeTruthy();
    expect(pointer.source.mf["fingerprint"]).toBeTruthy();
    expect(Object.keys(pointer.counts).sort()).toEqual(["branches", "caen_firm", "caen_names", "firms", "latest", "mf_meta", "onrc_meta", "people", "sheets", "statements", "status_names"]);
    for (const [table, n] of Object.entries(pointer.counts)) expect((await db.prepare(`SELECT count(*) AS n FROM "${table}"`).first<{ n: number }>())?.n, table).toBe(n);
    expect(pointer.counts["firms"]).toBeGreaterThan(20);
  });

  it("makes full-text tables that answer their probes, accents and prefixes aside", async () => {
    expect(pointer.probes.map((p) => p.table).sort()).toEqual(["firm_names", "people_names"]);
    for (const p of pointer.probes) expect((await db.prepare(`SELECT count(*) AS n FROM ${p.table} WHERE ${p.table} MATCH ?`).bind(p.match).first<{ n: number }>())?.n, p.table).toBe(p.count);
    const hit = await d1Registry.searchFirms({ match: '"brutaria" "zor"*', activity: "main", includeDeregistered: false, limit: 5, offset: 0 });
    expect(hit.map((f) => f.name)).toEqual(["BRUTĂRIA ZORILE SRL"]);
  });

  it("can be applied again over an older build: reset drops everything and the same counts come back", async () => {
    await apply(db, out, pointer);
    for (const [table, n] of Object.entries(pointer.counts)) expect((await db.prepare(`SELECT count(*) AS n FROM "${table}"`).first<{ n: number }>())?.n, table).toBe(n);
  });

  it("splits statements to a smaller limit when asked", async () => {
    const small = scratch();
    const p = await exportD1({ onrc: join(node.stateDir, "onrc.sqlite"), mf: join(node.stateDir, "mf.sqlite"), out: small, maxStatementBytes: 1500 });
    for (const f of p.files) for (const line of readFileSync(join(small, f.name), "utf8").split("\n")) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(1500);
    expect(p.counts).toEqual(pointer.counts);
  });
});

describe("every use case answers from D1 as it does from the attached files", () => {
  const search = (args: Partial<Parameters<typeof searchCompanies>[2]>) => ({ activity: "main" as const, include_deregistered: false, limit: 20, offset: 0, ...args });
  const searches = [
    { name: "brutaria" },
    { name: "BRUTĂRIA ZOR" },
    { name: "zorile brutaria" },
    { name: "soft demo" },
    { name: "lumina", include_deregistered: true },
    { caen: "4120" },
    { caen: "6210" },
    { caen: "4120", activity: "authorised" as const },
    { county: "cluj" },
    { county: "cluj", limit: 2, offset: 2 },
    { county: "bucuresti" },
    { locality: "cluj-napoca" },
    { locality: "bucuresti sectorul 6" },
    { county: "timis", include_deregistered: true },
    { legal_form: "IF", county: "mures" },
    { name: "transport", county: "cluj" },
  ].map(search);

  it("search_companies", async () => {
    for (const args of searches) expect(await searchCompanies(d1, d1Registry, args), JSON.stringify(args)).toEqual(await searchCompanies(node.deps, node.registry, args));
  });

  it("find_person", async () => {
    for (const args of [{ name: "popescu ana" }, { name: "ana popescu" }, { name: "sampleanu", role: "membru" }, { name: "popescu", role: "lichid" }, { name: "ana", county: "bucuresti" }, { name: "ana", county: "iasi" }, { name: "demonescu" }].map((a) => ({ limit: 30, offset: 0, ...a }))) {
      expect(await findPeople(d1, d1Registry, args), JSON.stringify(args)).toEqual(await findPeople(node.deps, node.registry, args));
    }
  });

  it("find_caen", async () => {
    for (const query of ["6210", "software", "brutarie", "4120", "nu exista"]) expect(await findCaen(d1, d1Registry, { query, limit: 15 }).catch((e: unknown) => e), query).toEqual(await findCaen(node.deps, node.registry, { query, limit: 15 }).catch((e: unknown) => e));
  });

  it("company and financials, by fiscal code and by register number", async () => {
    for (const ref of ["32601971", "30371710", "J23/1052/2008", "40779598", "38549333", "J52/2196/1993", "41523015", "39664462", "35947369", "J40/23578/1997"]) {
      expect(await company(d1, d1Registry, { company: ref, live: false }), ref).toEqual(await company(node.deps, node.registry, { company: ref, live: false }));
    }
    for (const ref of ["32601971", "40779598", "35947369", "30371710"]) {
      for (const detail of [false, true]) expect(await financials(d1, d1Registry, { company: ref, live: false, detail }), `${ref} ${detail}`).toEqual(await financials(node.deps, node.registry, { company: ref, live: false, detail }));
    }
  });

  it("health says what was built", async () => {
    const [fromD1, fromNode] = await Promise.all([health(d1, d1Registry), health(node.deps, node.registry)]);
    expect(fromD1.register).toMatchObject({ loaded: true, snapshot: fromNode.register.snapshot, companies: fromNode.register.companies, people: fromNode.register.people, built_at: fromNode.register.built_at });
    expect(fromD1.financial_statements).toMatchObject({ loaded: true, years: fromNode.financial_statements.years, statements: fromNode.financial_statements.statements, newest_year_published: fromNode.financial_statements.newest_year_published });
  });
});

describe("the build script's run", () => {
  const catalogueFetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    const fq = url.searchParams.get("fq") ?? "";
    const body = fq.includes("organization:onrc") ? CKAN_ONRC : fq.includes("organization:mfp") ? CKAN_MF : undefined;
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(body, { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const options = (dir: string) => ({
    out: join(dir, "out"),
    stateDir: join(dir, "state"),
    catalogue: makeCatalogue({ fetch: catalogueFetch }),
    download: async (url: string, path: string) => {
      const file = FILE_OF[url];
      if (file === undefined) throw new Error(`${url} is not a fixture`);
      await copyFile(new URL(file, FIXTURES), path);
    },
    runBuild: inProcess,
    now: () => NOW,
  });

  it("downloads, builds and exports; then, given its own pointer, finds nothing new and writes nothing", async () => {
    const dir = scratch();
    const first = await buildExport(options(dir));
    expect(first.changed).toBe(true);
    const written = JSON.parse(readFileSync(join(dir, "out", "pointer.json"), "utf8")) as D1Pointer;
    expect(written.counts["firms"]).toBeGreaterThan(20);
    rmSync(join(dir, "out"), { recursive: true });
    const again = await buildExport({ ...options(dir), current: written });
    expect(again.changed).toBe(false);
    expect(() => readdirSync(join(dir, "out"))).toThrow();
  });

  it("builds again when the live pointer is for other data", async () => {
    const dir = scratch();
    const result = await buildExport({ ...options(dir), current: { source: { onrc: { fingerprint: "older" }, mf: { fingerprint: "older" } } } });
    expect(result.changed).toBe(true);
  });
});

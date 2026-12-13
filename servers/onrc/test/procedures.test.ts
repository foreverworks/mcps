/**
 * The published procedures: what `operations` and `requirements` answer, and
 * how the dataset behind them is kept (by the Hub's revision, on disk and in
 * memory, looked at most once an hour, kept when the Hub is down). The Hub is
 * a fake behind an injected fetch; the Parquet file is the fixture's.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";
import { describe, expect, it, vi } from "vitest";

import { buildDeps } from "../src/composition.js";
import { lookup, operationsOf, slug } from "../src/domain/procedures.js";
import { CHECK_EVERY_SECONDS, FILE_PATH, makeProcedures, MAX_BYTES, readProcedures, REMEMBER_FAILURE_SECONDS, START_TIMEOUT_MS } from "../src/infra/dataset.js";
import { policy } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { errorOf, parse, stateDir } from "./helpers.js";
import { type FixtureRow, fixtureRows, proceduresParquet } from "./procedures.fixture.js";

const DATASET = "example-org/official-sources";
const HUB = "https://hub.example.test";
const REV_1 = "1".repeat(40);
const REV_2 = "2".repeat(40);

/** A fake Hub: `main` points at a revision; each revision has its file. `down` makes every request fail. */
const fakeHub = (files: Record<string, Uint8Array>, main: string) => {
  const state = { main, down: false, requests: [] as string[], files };
  const fetcher = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    state.requests.push(url);
    if (state.down) throw new TypeError("fetch failed");
    if (url === `${HUB}/api/datasets/${DATASET}/revision/main`) return Response.json({ id: DATASET, sha: state.main });
    const resolved = /\/resolve\/([0-9a-f]{40})\/(.+)$/.exec(url);
    const bytes = resolved && resolved[2] === FILE_PATH ? state.files[resolved[1] ?? ""] : undefined;
    return bytes === undefined ? new Response("not found", { status: 404 }) : new Response(bytes);
  }) as typeof fetch;
  return { state, fetcher, requests: state.requests, downloads: () => state.requests.filter((u) => u.includes("/resolve/")), checks: () => state.requests.filter((u) => u.includes("/revision/")) };
};

const clock = (start = 1_800_000_000) => {
  const t = { now: start };
  return { t, now: () => t.now };
};

const NEWER: FixtureRow = {
  ...(fixtureRows[3] as FixtureRow),
  operation: "radiere-pfa",
  title: "Radierea unei persoane fizice autorizate",
  source_url: "https://example.org/onrc/pfa/radiere",
};

describe("the dataset's rows", () => {
  it("reads the Parquet file the pipeline publishes, dates and lists included", async () => {
    const rows = await readProcedures(proceduresParquet());
    expect(rows).toHaveLength(4);
    const current = rows[0];
    expect(current).toMatchObject({ entity: "srl", operation: "sedii-secundare", observedAt: "2026-12-10", fees: ["Taxa de inregistrare a mentiunii: 100 lei"] });
    expect(current?.replacedAt).toBeUndefined();
    expect(rows[1]?.replacedAt).toBe("2026-12-10");
    expect(rows[1]?.fees).toEqual([]);
  });

  it("reads a zstd file, the compression the pipeline writes", async () => {
    // test/fixtures/requirements-zstd.parquet was made with DuckDB (`uv run --with duckdb python`): the same four
    // rows as proceduresParquet(), with observed_at and replaced_at as DATE, fees, legal_basis and notes as
    // VARCHAR[], documents as a JSON VARCHAR, written by `COPY requirements TO '...' (FORMAT parquet, COMPRESSION zstd)`.
    const rows = await readProcedures(readFileSync(join(import.meta.dirname, "fixtures", "requirements-zstd.parquet")));
    expect(rows).toEqual(await readProcedures(proceduresParquet()));
    expect(rows[0]).toMatchObject({ entity: "srl", observedAt: "2026-12-10", fees: ["Taxa de inregistrare a mentiunii: 100 lei"] });
    expect(rows[1]?.replacedAt).toBe("2026-12-10");
  });

  it("fails as drift when a column the contract names is missing", async () => {
    const { parquetWriteBuffer } = await import("hyparquet-writer");
    const bytes = new Uint8Array(parquetWriteBuffer({ columnData: [{ name: "entity", data: ["srl"], type: "STRING" }] }));
    expect(await errorOf(() => readProcedures(bytes))).toMatchObject({ kind: "drift" });
  });

  it("fails as drift, naming the format, for a file that is not Parquet", async () => {
    expect(await errorOf(() => readProcedures(new TextEncoder().encode("<html>maintenance</html>")))).toMatchObject({ kind: "drift", message: expect.stringContaining("Parquet") });
  });
});

describe("operations and lookups", () => {
  it("lists only the versions in force, by entity type", async () => {
    const entities = operationsOf(await readProcedures(proceduresParquet()));
    expect(entities.map((e) => e.entity)).toEqual(["srl", "pfa"]);
    expect(entities[0]?.operations).toEqual([
      { operation: "schimbare-sediu-social", title: "Schimbarea sediului social", observed_at: "2026-12-09" },
      { operation: "sedii-secundare", title: "Infiintarea unui sediu secundar (sucursala, agentie, punct de lucru)", observed_at: "2026-12-10" },
    ]);
  });

  it("finds an operation by its name or its title, whatever the case, spacing or diacritics", async () => {
    const rows = await readProcedures(proceduresParquet());
    for (const asked of ["sedii-secundare", "Sedii secundare", "SEDII_SECUNDARE", " sedii  secundare "]) expect(lookup(rows, "SRL", asked).kind).toBe("found");
    expect(lookup(rows, "srl", "Schimbarea sediului social").kind).toBe("found");
    expect(slug("Înființarea sediului")).toBe("infiintarea-sediului");
  });

  it("never answers with the superseded version", async () => {
    const rows = await readProcedures(proceduresParquet());
    const found = lookup(rows, "srl", "sedii-secundare");
    expect(found.kind === "found" && found.procedure.documents).toHaveLength(5);
  });
});

describe("the dataset on the Hub", () => {
  const make = (hub: ReturnType<typeof fakeHub>, c: ReturnType<typeof clock>, dir = stateDir()) => makeProcedures({ dataset: DATASET, hub: HUB, stateDir: dir, now: c.now, fetch: hub.fetcher });

  it("resolves main's revision, downloads the file at that revision and keeps it by revision", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet() }, REV_1);
    const dir = stateDir();
    const snapshot = await make(hub, clock(), dir).load();
    expect(snapshot).toMatchObject({ dataset: DATASET, revision: REV_1 });
    expect(snapshot.stale).toBeUndefined();
    expect(snapshot.procedures).toHaveLength(4);
    expect(hub.requests).toEqual([`${HUB}/api/datasets/${DATASET}/revision/main`, `${HUB}/datasets/${DATASET}/resolve/${REV_1}/onrc/requirements.parquet`]);
    expect(readdirSync(dir).sort()).toEqual(["procedures.json", `requirements-${REV_1}.parquet`]);
  });

  it("answers from memory, and looks for a new revision at most once an hour", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet() }, REV_1);
    const c = clock();
    const source = make(hub, c);
    await source.load();
    c.t.now += CHECK_EVERY_SECONDS - 1;
    await source.load();
    await source.load();
    await source.idle();
    expect(hub.requests).toHaveLength(2);
    c.t.now += 2;
    await source.load();
    await source.idle();
    expect(hub.checks()).toHaveLength(2);
    expect(hub.downloads()).toHaveLength(1);
    expect((await source.load()).checkedAt).toBe(c.t.now);
  });

  it("follows a new revision: answers with the held one at once, downloads the new one behind it, and drops the old file", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet(), [REV_2]: proceduresParquet([NEWER]) }, REV_1);
    const dir = stateDir();
    const c = clock();
    const source = make(hub, c, dir);
    expect((await source.load()).procedures).toHaveLength(4);
    hub.state.main = REV_2;
    expect((await source.load()).revision).toBe(REV_1);
    c.t.now += CHECK_EVERY_SECONDS;
    expect((await source.load()).revision).toBe(REV_1);
    await source.idle();
    const next = await source.load();
    expect(next).toMatchObject({ revision: REV_2 });
    expect(next.procedures).toHaveLength(5);
    expect(hub.downloads()).toEqual([`${HUB}/datasets/${DATASET}/resolve/${REV_1}/onrc/requirements.parquet`, `${HUB}/datasets/${DATASET}/resolve/${REV_2}/onrc/requirements.parquet`]);
    expect(readdirSync(dir).sort()).toEqual(["procedures.json", `requirements-${REV_2}.parquet`]);
  });

  it("serves the cached revision when a refresh fails, and says how old it is", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet() }, REV_1);
    const c = clock();
    const source = make(hub, c);
    const first = await source.load();
    hub.state.down = true;
    c.t.now += 5 * 3600;
    expect((await source.load()).stale).toBeUndefined();
    await source.idle();
    const kept = await source.load();
    expect(kept.revision).toBe(REV_1);
    expect(kept.procedures).toHaveLength(first.procedures.length);
    expect(kept.stale).toContain("failed");
    expect(kept.fetchedAt).toBe(first.fetchedAt);
    // The failed look counts as a look: the next one is an hour later, not at once.
    const before = hub.requests.length;
    await source.load();
    await source.idle();
    expect(hub.requests).toHaveLength(before);
    // And the Hub coming back clears it.
    hub.state.down = false;
    c.t.now += CHECK_EVERY_SECONDS;
    await source.load();
    await source.idle();
    expect((await source.load()).stale).toBeUndefined();
  });

  it("keeps the good copy when a new revision's file cannot be read", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet(), [REV_2]: new TextEncoder().encode("<html>maintenance</html>") }, REV_1);
    const dir = stateDir();
    const c = clock();
    const source = make(hub, c, dir);
    await source.load();
    hub.state.main = REV_2;
    c.t.now += CHECK_EVERY_SECONDS;
    await source.load();
    await source.idle();
    const kept = await source.load();
    expect(kept).toMatchObject({ revision: REV_1 });
    expect(kept.stale).toContain("Parquet");
    expect(existsSync(join(dir, `requirements-${REV_1}.parquet`))).toBe(true);
    expect(existsSync(join(dir, `requirements-${REV_2}.parquet`))).toBe(false);
  });

  it("refuses a file with no current row as drift and keeps the good copy", async () => {
    const replaced = fixtureRows.filter((r) => r.replaced_at !== null);
    const hub = fakeHub({ [REV_1]: proceduresParquet(), [REV_2]: proceduresParquet([], replaced) }, REV_1);
    const c = clock();
    const source = make(hub, c);
    await source.load();
    hub.state.main = REV_2;
    c.t.now += CHECK_EVERY_SECONDS;
    await source.load();
    await source.idle();
    const kept = await source.load();
    expect(kept.revision).toBe(REV_1);
    expect(kept.stale).toContain("no current operation");
    expect(await errorOf(() => readProcedures(proceduresParquet([], replaced)))).toMatchObject({ kind: "drift" });
  });

  it("refuses a download over 20 MB, by its Content-Length or by what arrives", async () => {
    const big = new Uint8Array(MAX_BYTES + 1);
    const serve = (headers: Record<string, string>) =>
      (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/revision/")) return Response.json({ sha: REV_1 });
        return new Response(big, { headers });
      }) as typeof fetch;
    for (const headers of [{ "content-length": String(big.length) }, {}]) {
      const source = makeProcedures({ dataset: DATASET, hub: HUB, stateDir: stateDir(), now: clock().now, fetch: serve(headers) });
      expect(await errorOf(() => source.load())).toMatchObject({ kind: "drift", message: expect.stringContaining("20 MB") });
    }
  });

  it("starts from the copy on disk at once: no request within the hour, a background check after it", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet() }, REV_1);
    const dir = stateDir();
    const c = clock();
    await make(hub, c, dir).load();
    const used = hub.requests.length;
    c.t.now += 600;
    const soon = make(hub, c, dir);
    expect((await soon.load()).revision).toBe(REV_1);
    await soon.idle();
    expect(hub.requests).toHaveLength(used);
    hub.state.down = true;
    c.t.now += 3 * 3600;
    const restarted = make(hub, c, dir);
    expect((await restarted.load()).revision).toBe(REV_1);
    await restarted.idle();
    expect(await restarted.load()).toMatchObject({ revision: REV_1, stale: expect.stringContaining("failed") });
  });

  it("with nothing kept and the Hub down, fails as procedures_unavailable, and does not ask again for a few minutes", async () => {
    const hub = fakeHub({}, REV_1);
    hub.state.down = true;
    const c = clock();
    const source = make(hub, c);
    expect(await errorOf(() => source.load())).toMatchObject({ kind: "procedures_unavailable" });
    const asked = hub.requests.length;
    expect(await errorOf(() => source.load())).toMatchObject({ kind: "procedures_unavailable" });
    expect(hub.requests).toHaveLength(asked);
    c.t.now += REMEMBER_FAILURE_SECONDS;
    hub.state.down = false;
    hub.state.files = { [REV_1]: proceduresParquet() };
    expect((await source.load()).revision).toBe(REV_1);
  });

  it("refuses an answer from the Hub that names no commit", async () => {
    const fetcher = (async () => Response.json({ id: DATASET })) as typeof fetch;
    const source = makeProcedures({ dataset: DATASET, hub: HUB, stateDir: stateDir(), now: clock().now, fetch: fetcher });
    expect(await errorOf(() => source.load())).toMatchObject({ kind: "drift" });
  });

  describe("a Hub that never answers", () => {
    /** A fetch that hangs for ever, except that it ends when it is aborted, as a real one does. */
    const asked = { n: 0 };
    const hanging = (() => {
      asked.n += 1;
      return new Promise<Response>(() => undefined);
    }) as unknown as typeof fetch;
    /** Real I/O (reading the state directory) comes before the first request, so let it happen before the clock moves. */
    const untilAsked = async (): Promise<void> => {
      while (asked.n === 0) await new Promise((resolve) => setImmediate(resolve));
    };
    const hangingUntilFlipped = (hub: ReturnType<typeof fakeHub>, state: { hang: boolean }) =>
      ((input: string | URL | Request, init?: RequestInit) => (state.hang ? new Promise<Response>(() => undefined) : hub.fetcher(input, init))) as typeof fetch;

    it("gives up a first read after 10 seconds and remembers the failure", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const c = clock();
        const source = makeProcedures({ dataset: DATASET, hub: HUB, stateDir: stateDir(), now: c.now, fetch: hanging });
        const first = errorOf(() => source.load());
        await untilAsked();
        await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS);
        expect(await first).toMatchObject({ kind: "procedures_unavailable", message: expect.stringContaining("10 seconds") });
        // Remembered: the next call fails at once, with no clock moving.
        expect(await errorOf(() => source.load())).toMatchObject({ kind: "procedures_unavailable" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("answers from the held copy at once while a check hangs, and says so after it gives up", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const hub = fakeHub({ [REV_1]: proceduresParquet() }, REV_1);
        const state = { hang: false };
        const c = clock();
        const source = makeProcedures({ dataset: DATASET, hub: HUB, stateDir: stateDir(), now: c.now, fetch: hangingUntilFlipped(hub, state) });
        await source.load();
        state.hang = true;
        c.t.now += CHECK_EVERY_SECONDS;
        // Resolves with no timer advanced: the answer does not wait for the Hub.
        const answer = await source.load();
        expect(answer).toMatchObject({ revision: REV_1 });
        expect(answer.stale).toBeUndefined();
        const idle = source.idle();
        await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS);
        await idle;
        expect(await source.load()).toMatchObject({ revision: REV_1, stale: expect.stringContaining("10 seconds") });
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("the tools", () => {
  /** The server as a client sees it, with no ONRC session anywhere and the Hub faked. */
  const served = async (hub: ReturnType<typeof fakeHub>, now = clock().now) => {
    const dir = stateDir();
    const { deps: built } = buildDeps({ ONRC_STATE_DIR: dir, ONRC_DATASET: DATASET, ONRC_DATASET_HUB: HUB }, { fetch: hub.fetcher, sleep: async () => undefined });
    // The dataset and the answers share this test's clock, so an hour can pass in a line.
    const deps = { ...built, now, procedures: makeProcedures({ dataset: DATASET, hub: HUB, stateDir: join(dir, "procedures"), now, fetch: hub.fetcher }) };
    const server = new McpServer({ name: "onrc", version: "test" });
    registerAll(guard(server, { service: "onrc", policy, log: () => undefined }), deps);
    const client = await connectInMemory(server);
    return { client, call: async (name: string, args: Record<string, unknown> = {}) => parse(await client.callTool({ name, arguments: args })), deps };
  };

  it("operations lists what is known, only the versions in force, without any session", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet() }, REV_1);
    const { call, deps } = await served(hub);
    expect(await deps.session.read()).toBeUndefined();
    const out = await call("operations");
    expect(out.dataset).toMatchObject({ name: DATASET, revision: REV_1 });
    expect(out.entities.map((e: { entity: string }) => e.entity)).toEqual(["srl", "pfa"]);
    expect(out.entities[0].operations.map((o: { operation: string }) => o.operation)).toEqual(["schimbare-sediu-social", "sedii-secundare"]);
    expect(out.entities[0].operations[1].observed_at).toBe("2026-12-10");
  });

  it("requirements for a branch of an SRL returns the owners' association aviz and the neighbours' consent with their conditions, sources and date", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet() }, REV_1);
    const { call } = await served(hub);
    const out = await call("requirements", { entity: "srl", operation: "sedii-secundare" });
    expect(out).toMatchObject({
      entity: "srl",
      operation: "sedii-secundare",
      source_url: "https://example.org/onrc/srl/sedii-secundare",
      read_from: "https://example.org/onrc/srl/sedii-secundare/documente",
      observed_at: "2026-12-10",
      dataset: { name: DATASET, revision: REV_1 },
      fees: ["Taxa de inregistrare a mentiunii: 100 lei"],
      legal_basis: ["Legea 26/1990, art. 4", "Legea 359/2004"],
    });
    const texts = out.documents.map((d: { text: string }) => d.text);
    expect(texts).toContain("Avizul asociatiei de proprietari");
    const aviz = out.documents.find((d: { text: string }) => d.text === "Avizul asociatiei de proprietari");
    expect(aviz).toMatchObject({ condition: "dupa-caz", case: "spatiul se afla intr-un imobil cu asociatie de proprietari" });
    const consent = out.documents.find((d: { text: string }) => d.text === "Acordul vecinilor");
    expect(consent).toMatchObject({ condition: "daca-este-cazul", forms: [{ code: "11-10-160", label: "Declaratie privind acordul vecinilor", url: "https://example.org/onrc/forms/11-10-160.pdf" }] });
    expect(out.notice).toContain("Not legal advice");
  });

  it("leaves out what the page did not give, and read_from when it is the source", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet() }, REV_1);
    const { call } = await served(hub);
    const out = await call("requirements", { entity: "srl", operation: "schimbare-sediu-social" });
    expect(out).not.toHaveProperty("fees");
    expect(out).not.toHaveProperty("legal_basis");
    expect(out).not.toHaveProperty("notes");
    expect(out).not.toHaveProperty("read_from");
    expect(out.documents[0]).not.toHaveProperty("case");
  });

  it("answers an unknown operation with the known ones for that entity type", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet() }, REV_1);
    const { call } = await served(hub);
    const out = await call("requirements", { entity: "pfa", operation: "sedii-secundare" });
    expect(out.error).toMatchObject({ kind: "unknown_procedure" });
    expect(out.error.message).toContain("inregistrare-pfa");
    expect(out.error.message).not.toContain("schimbare-sediu-social");
    expect(out.error.remedy).toContain("operations");
    const unknownEntity = await call("requirements", { entity: "sa", operation: "x" });
    expect(unknownEntity.error.message).toContain("srl");
    expect(unknownEntity.error.message).toContain("pfa");
  });

  it("says how stale it is when the Hub is down after a first read", async () => {
    const hub = fakeHub({ [REV_1]: proceduresParquet() }, REV_1);
    const c = clock();
    const { call, deps } = await served(hub, c.now);
    await call("operations");
    hub.state.down = true;
    c.t.now += 30 * 3600;
    // The first call after the hour answers at once and checks behind the answer; the next says what the check found.
    await call("requirements", { entity: "srl", operation: "sedii-secundare" });
    await deps.procedures.idle();
    const out = await call("requirements", { entity: "srl", operation: "sedii-secundare" });
    expect(out.dataset.stale).toMatch(/failed.*fetched 30 hours ago/);
    expect(out.dataset.revision).toBe(REV_1);
  });

  it("the failure of a first read is a tagged error with a remedy, not a crash", async () => {
    const hub = fakeHub({}, REV_1);
    hub.state.down = true;
    const { call } = await served(hub);
    const out = await call("operations");
    expect(out.error).toMatchObject({ kind: "procedures_unavailable" });
    expect(out.error.remedy).toContain("retry");
  });
});

describe("the settings", () => {
  it("default to the published dataset on Hugging Face, and stop the start for one that cannot be read", async () => {
    const { configFrom } = await import("../src/infra/config.js");
    expect(configFrom({})).toMatchObject({ dataset: "foreverworks/surse-oficiale-ro", datasetHub: "https://huggingface.co" });
    expect(configFrom({ ONRC_DATASET: " a-b/c.d ", ONRC_DATASET_HUB: "https://mirror.example.test/" })).toMatchObject({ dataset: "a-b/c.d", datasetHub: "https://mirror.example.test" });
    expect(() => configFrom({ ONRC_DATASET: "no-owner" })).toThrow(/ONRC_DATASET/);
    expect(() => configFrom({ ONRC_DATASET_HUB: "mirror" })).toThrow(/ONRC_DATASET_HUB/);
  });
});

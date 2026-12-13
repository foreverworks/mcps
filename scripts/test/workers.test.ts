import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { miniflareOptions, needsMiniflare, olderDate, seedBucketOf, workerdConfig } from "../workers-smoke.js";
import { sha256Sums, workerConfigOf, workerdDateOf, workerServers } from "../workers.js";

const CONFIG = { main_module: "bnr.mjs", compatibility_date: "2026-12-01", compatibility_flags: ["nodejs_compat"] };

describe("the Worker build", () => {
  it("reads the newest compatibility date from workerd's version", () => {
    expect(workerdDateOf("1.20261210.1")).toBe("2026-12-10");
    expect(() => workerdDateOf("2.0.0")).toThrow(/names its date/);
  });

  it("takes a worker.json that names the server's bundle, a date the pinned workerd supports, and nodejs_compat", () => {
    expect(workerConfigOf("bnr", CONFIG, "2026-12-10")).toEqual(CONFIG);
    expect(() => workerConfigOf("ecb", CONFIG, "2026-12-10")).toThrow(/main_module is bnr.mjs, not ecb.mjs/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, compatibility_date: "2026-12-11" }, "2026-12-10")).toThrow(/later than 2026-12-10/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, compatibility_flags: [] }, "2026-12-10")).toThrow(/must include nodejs_compat/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, name: "bnr" }, "2026-12-10")).toThrow(/holds exactly compatibility_date, compatibility_flags, main_module/);
  });

  it("takes the Durable Object bindings a Worker declares, each a name and the class its module exports", () => {
    const paced = { ...CONFIG, durable_objects: [{ name: "MCP_PACER", class_name: "UpstreamPacer" }] };
    expect(workerConfigOf("bnr", paced, "2026-12-10")).toEqual(paced);
    expect(() => workerConfigOf("bnr", { ...CONFIG, durable_objects: [] }, "2026-12-10")).toThrow(/durable_objects is not a list of bindings/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, durable_objects: [{ name: "MCP_PACER" }] }, "2026-12-10")).toThrow(/holds exactly name and class_name/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, durable_objects: [{ name: "MCP PACER", class_name: "UpstreamPacer" }] }, "2026-12-10")).toThrow(/are identifiers/);
    const twice = { name: "MCP_PACER", class_name: "UpstreamPacer" };
    expect(() => workerConfigOf("bnr", { ...CONFIG, durable_objects: [twice, twice] }, "2026-12-10")).toThrow(/binds a name twice/);
  });

  it("takes the R2 buckets and D1 databases a Worker declares, each exactly a name, kept as written", () => {
    const stored = { ...CONFIG, r2_buckets: [{ name: "MCP_DATA" }] };
    expect(workerConfigOf("bnr", stored, "2026-12-10")).toEqual(stored);
    const queried = { ...CONFIG, d1_databases: [{ name: "MCP_DB_BLUE" }, { name: "MCP_DB_GREEN" }] };
    expect(workerConfigOf("bnr", queried, "2026-12-10")).toEqual(queried);
    const all = { ...CONFIG, durable_objects: [{ name: "MCP_PACER", class_name: "UpstreamPacer" }], ...stored, ...queried };
    expect(workerConfigOf("bnr", all, "2026-12-10")).toEqual(all);
    expect(() => workerConfigOf("bnr", { ...CONFIG, r2_buckets: [] }, "2026-12-10")).toThrow(/r2_buckets is not a list of bindings/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, d1_databases: "MCP_DB_BLUE" }, "2026-12-10")).toThrow(/d1_databases is not a list of bindings/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, r2_buckets: [{ name: "MCP_DATA", id: "abc" }] }, "2026-12-10")).toThrow(/r2_buckets\[0\] has id, name: each holds exactly name/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, r2_buckets: [{}] }, "2026-12-10")).toThrow(/has nothing/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, d1_databases: [{ name: "MCP DB" }] }, "2026-12-10")).toThrow(/d1_databases\[0\]: name is an identifier/);
  });

  it("takes the Analytics Engine datasets a Worker declares, each exactly a name and a dataset", () => {
    const usage = { ...CONFIG, analytics_engine_datasets: [{ name: "MCP_USAGE", dataset: "mcp_usage" }] };
    expect(workerConfigOf("bnr", usage, "2026-12-10")).toEqual(usage);
    expect(() => workerConfigOf("bnr", { ...CONFIG, analytics_engine_datasets: [] }, "2026-12-10")).toThrow(/analytics_engine_datasets is not a list of bindings/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, analytics_engine_datasets: [{ name: "MCP_USAGE" }] }, "2026-12-10")).toThrow(/each holds exactly name and dataset/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, analytics_engine_datasets: [{ name: "MCP USAGE", dataset: "mcp_usage" }] }, "2026-12-10")).toThrow(/name is an identifier/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, analytics_engine_datasets: [{ name: "MCP_USAGE", dataset: "Mcp-Usage" }] }, "2026-12-10")).toThrow(/dataset is a name of lower case letters/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, d1_databases: [{ name: "MCP_USAGE" }] }, "2026-12-10")).toThrow(/d1_databases binds MCP_USAGE.*only ever as a analytics_engine_datasets binding/);
    expect(() => workerConfigOf("bnr", { ...usage, r2_buckets: [{ name: "MCP_USAGE" }] }, "2026-12-10")).toThrow(/r2_buckets binds MCP_USAGE/);
  });

  it("refuses a name used twice, in one list or across the bindings", () => {
    expect(() => workerConfigOf("bnr", { ...CONFIG, r2_buckets: [{ name: "MCP_DATA" }, { name: "MCP_DATA" }] }, "2026-12-10")).toThrow(/binds the name MCP_DATA twice/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, r2_buckets: [{ name: "BOOKS" }], d1_databases: [{ name: "BOOKS" }] }, "2026-12-10")).toThrow(/binds the name BOOKS twice/);
    expect(() =>
      workerConfigOf("bnr", { ...CONFIG, durable_objects: [{ name: "LOCKS", class_name: "UpstreamPacer" }], r2_buckets: [{ name: "LOCKS" }] }, "2026-12-10"),
    ).toThrow(/binds the name LOCKS twice/);
  });

  it("refuses a binding name the kit reads for itself, except where it is meant to be declared", () => {
    expect(() => workerConfigOf("bnr", { ...CONFIG, d1_databases: [{ name: "MCP_PACER" }] }, "2026-12-10")).toThrow(/d1_databases binds MCP_PACER, a name the kit reads for itself, only ever as a durable_objects binding/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, durable_objects: [{ name: "MCP_DATA", class_name: "UpstreamPacer" }] }, "2026-12-10")).toThrow(/durable_objects binds MCP_DATA.*only ever as a r2_buckets binding/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, d1_databases: [{ name: "MCP_DATA" }] }, "2026-12-10")).toThrow(/binds MCP_DATA/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, r2_buckets: [{ name: "MCP_RATE_LIMITER" }] }, "2026-12-10")).toThrow(/never declared here/);
    expect(() => workerConfigOf("bnr", { ...CONFIG, r2_buckets: [{ name: "MCP_SHARED_RATE_LIMITER" }] }, "2026-12-10")).toThrow(/never declared here/);
  });

  it("finds every server with a Worker entry, each with a worker.json that passes", () => {
    const servers = workerServers();
    expect(servers).toEqual(expect.arrayContaining(["anaf-efactura", "bnr", "ecb"]));
    const newest = workerdDateOf((JSON.parse(readFileSync(new URL("../../node_modules/workerd/package.json", import.meta.url), "utf8")) as { version: string }).version);
    for (const server of servers) {
      expect(() => workerConfigOf(server, JSON.parse(readFileSync(new URL(`../../servers/${server}/worker.json`, import.meta.url), "utf8")), newest)).not.toThrow();
    }
    // And no server has a worker.json without an entry to build.
    const configs = readdirSync(new URL("../../servers/", import.meta.url)).filter((name) => {
      try {
        readFileSync(new URL(`../../servers/${name}/worker.json`, import.meta.url));
        return true;
      } catch {
        return false;
      }
    });
    expect(configs.sort()).toEqual([...servers]);
  });

  it("writes SHA256SUMS as sha256sum does, in name order", () => {
    const sums = sha256Sums(new Map([["b.mjs", new TextEncoder().encode("b")], ["a.json", new TextEncoder().encode("")]]));
    expect(sums).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  a.json\n" + "3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d  b.mjs\n",
    );
  });

  it("runs the smoke in workerd with the bundle's date and flags, and its variables as text", () => {
    const config = workerdConfig("bnr.mjs", CONFIG, 18_000, { MCP_HTTP_PATH: "/bnr" });
    expect(config).toContain('modules = [ (name = "bnr.mjs", esModule = embed "bnr.mjs") ]');
    expect(config).toContain('compatibilityDate = "2026-12-01"');
    expect(config).toContain('compatibilityFlags = ["nodejs_compat"]');
    expect(config).toContain('bindings = [(name = "MCP_HTTP_PATH", text = "/bnr")]');
    expect(config).toContain('address = "127.0.0.1:18000"');
    expect(config).not.toContain("durableObject");
  });

  it("runs a paced Worker as isolates that share one Durable Object namespace, held in memory by the first", () => {
    const paced = { ...CONFIG, durable_objects: [{ name: "MCP_PACER", class_name: "UpstreamPacer" }] };
    const config = workerdConfig("bnr.mjs", paced, [18_000, 18_001], {}, { allow: ["public", "local"] });
    expect(config).toContain('durableObjectNamespaces = [(className = "UpstreamPacer", uniqueKey = "smoke-UpstreamPacer")]');
    expect(config).toContain("durableObjectStorage = (inMemory = void)");
    expect(config).toContain('(name = "MCP_PACER", durableObjectNamespace = "UpstreamPacer")');
    expect(config).toContain('(name = "MCP_PACER", durableObjectNamespace = (className = "UpstreamPacer", serviceName = "main"))');
    expect(config).toContain('(name = "http1", address = "127.0.0.1:18001", http = (), service = "main1")');
    expect(config).toContain('allow = ["public", "local"]');
    expect(workerdConfig("bnr.mjs", paced, 18_000, {}, { durableObjects: false })).not.toContain("durableObject");
  });
});

describe("the Worker smoke for a server with data", () => {
  const data = { ...CONFIG, r2_buckets: [{ name: "MCP_DATA" }], d1_databases: [{ name: "MCP_DB_BLUE" }, { name: "MCP_DB_GREEN" }], durable_objects: [{ name: "MCP_PACER", class_name: "UpstreamPacer" }] };

  it("runs under Miniflare when the Worker declares R2 buckets or D1 databases, and under workerd otherwise", () => {
    expect(needsMiniflare(CONFIG)).toBe(false);
    expect(needsMiniflare({ ...CONFIG, durable_objects: [{ name: "MCP_PACER", class_name: "UpstreamPacer" }] })).toBe(false);
    expect(needsMiniflare({ r2_buckets: [{ name: "MCP_DATA" }] })).toBe(true);
    expect(needsMiniflare({ d1_databases: [{ name: "MCP_DB_BLUE" }] })).toBe(true);
  });

  it("seeds the bucket named MCP_DATA, else the first", () => {
    expect(seedBucketOf({ r2_buckets: [{ name: "OTHER" }, { name: "MCP_DATA" }] })).toBe("MCP_DATA");
    expect(seedBucketOf({ r2_buckets: [{ name: "OTHER" }] })).toBe("OTHER");
    expect(seedBucketOf({})).toBeUndefined();
  });

  it("gives Miniflare the declared bindings, the variables as text, the caller header, and the older of the two dates", () => {
    const options = miniflareOptions("/tmp/bnr.mjs", data, 18_000, { MCP_HTTP_PATH: "/bnr" }, olderDate("2026-12-10", "2026-12-08"));
    expect(options).toMatchObject({
      modules: [{ type: "ESModule", path: "/tmp/bnr.mjs" }],
      modulesRoot: "/tmp",
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat"],
      bindings: { MCP_HTTP_PATH: "/bnr" },
      r2Buckets: ["MCP_DATA"],
      d1Databases: ["MCP_DB_BLUE", "MCP_DB_GREEN"],
      durableObjects: { MCP_PACER: "UpstreamPacer" },
      stripCfConnectingIp: false,
      host: "127.0.0.1",
      port: 18_000,
    });
  });
});

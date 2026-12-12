import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { workerdConfig } from "../workers-smoke.js";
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

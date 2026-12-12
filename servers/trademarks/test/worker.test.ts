/**
 * The Worker entry (src/worker.ts) as the Workers runtime loads it: its
 * variables in process.env before the module runs, its icon as bytes (the
 * bundle's Data rule, stood in for here), and requests through its `fetch`,
 * against a fake USPTO search. scripts/workers-smoke.ts runs the real bundle
 * in workerd against the real one, and through the shared pacer.
 */
import { readFileSync } from "node:fs";

import { packageIdentity, packageVersion } from "@foreverworks/mcp-kit";
import type { WorkerHandler } from "@foreverworks/mcp-kit/worker";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { workerEnvOf } from "../src/workerEnv.js";
import { usptoAnswer } from "./fixtures.js";

vi.mock("../icons/icon-48.png", async () => {
  const { readFileSync: read } = await import("node:fs");
  return { default: read(new URL("../icons/icon-48.png", import.meta.url)) };
});

// Where download_mark_documents writes is worked out on Node only: a Worker has no state folder.
vi.mock("../src/infra/outbox.js", () => ({
  makeOutbox: () => {
    throw new Error("the outbox folder was worked out on Workers");
  },
}));

const INDEX = new URL("../src/index.ts", import.meta.url).href;

const post = (handler: WorkerHandler, body: unknown, from = "192.0.2.10"): Promise<Response> =>
  handler.fetch(
    new Request("https://mcp.example.com/trademarks", {
      method: "POST",
      headers: { host: "mcp.example.com", "cf-connecting-ip": from, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
    }),
  );

describe("trademarks on Workers", () => {
  const asked: string[] = [];
  let handler: WorkerHandler;

  beforeAll(async () => {
    vi.stubEnv("MCP_HTTP_PUBLIC_HOSTS", "mcp.example.com");
    vi.stubEnv("MCP_HTTP_PATH", "/trademarks");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    handler = (await import("../src/worker.js")).default;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // Stubbed for each test: the shared configuration takes every global stub back after one.
  beforeEach(() => {
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      asked.push(url.href);
      return url.hostname === "tmsearch.uspto.gov" ? Response.json(usptoAnswer()) : new Response("not found", { status: 404 });
    });
  });

  it("announces what the Node server reads from disk, and the search toolset's instructions", async () => {
    const answer = (await (await post(handler, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } })).json()) as {
      result: { serverInfo: unknown; instructions: string };
    };
    expect(answer.result.serverInfo).toEqual({ name: "trademarks", version: packageVersion(INDEX), ...packageIdentity(INDEX), icons: [...packageIdentity(INDEX).icons] });
    expect(answer.result.instructions).toMatch(/A mark's status history and documents are not on this server\.$/);
  });

  it("lists the search toolset's tools as the Node server does", async () => {
    const answer = (await (await post(handler, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })).json()) as { result: { tools: { name: string }[] } };
    const all = JSON.parse(readFileSync(new URL("./tools.snapshot.json", import.meta.url), "utf8")) as { name: string }[];
    expect(answer.result.tools).toEqual(all.filter((tool) => ["health", "search_marks", "get_mark"].includes(tool.name)));
  });

  it("searches the US register, and only it", async () => {
    const answer = (await (await post(handler, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_marks", arguments: { name: "Harbor" } } })).json()) as {
      result: { structuredContent: { offices: { office: string; searched: boolean }[] } };
    };
    expect(answer.result.structuredContent.offices.find((o) => o.office === "US")).toMatchObject({ searched: true });
    expect(answer.result.structuredContent.offices.find((o) => o.office === "EM")).toMatchObject({ searched: false });
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((href) => href.startsWith("https://tmsearch.uspto.gov/"))).toBe(true);
  });
});

describe("trademarks' variables on Workers", () => {
  it("serves the search toolset on USPTO when nothing says otherwise", () => {
    expect(workerEnvOf({})).toMatchObject({ TRADEMARKS_TOOLSETS: "search", TRADEMARKS_SOURCES: "uspto" });
    expect(workerEnvOf({ TRADEMARKS_TOOLSETS: "records", TRADEMARKS_SOURCES: "uspto" })).toMatchObject({ TRADEMARKS_TOOLSETS: "records" });
  });

  it("searches EUIPO only with both of its credentials", () => {
    expect(workerEnvOf({ EUIPO_CLIENT_ID: "id" })).toMatchObject({ TRADEMARKS_SOURCES: "uspto" });
    expect(workerEnvOf({ EUIPO_CLIENT_ID: "id", EUIPO_CLIENT_SECRET: "secret" })).toMatchObject({ TRADEMARKS_SOURCES: "uspto,euipo" });
    expect(() => workerEnvOf({ TRADEMARKS_SOURCES: "uspto,euipo" })).toThrow(/names euipo, but EUIPO_CLIENT_ID and EUIPO_CLIENT_SECRET are not both set/);
    expect(workerEnvOf({ TRADEMARKS_SOURCES: "EUIPO", EUIPO_CLIENT_ID: "id", EUIPO_CLIENT_SECRET: "secret" })).toMatchObject({ TRADEMARKS_SOURCES: "euipo" });
  });

  it("refuses the variables that name a file, which a Worker does not have", () => {
    expect(() => workerEnvOf({ EUIPO_CLIENT_ID_FILE: "/run/id" })).toThrow(/EUIPO_CLIENT_ID_FILE is set, but a Worker has no files/);
    expect(() => workerEnvOf({ TRADEMARKS_STATE_DIR: "/var/lib/x", TRADEMARKS_OUTBOX_DIR: "/srv/out" })).toThrow(/TRADEMARKS_OUTBOX_DIR, TRADEMARKS_STATE_DIR are set/);
  });
});

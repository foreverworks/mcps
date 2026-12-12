/**
 * The Worker entry (src/worker.ts) as the Workers runtime loads it: its
 * variables in process.env before the module runs, its icon as bytes (the
 * bundle's Data rule, stood in for here), and requests through its `fetch`,
 * against a fake curs.bnr.ro. scripts/workers-smoke.ts runs the real bundle in
 * workerd against the real one.
 */
import { readFileSync } from "node:fs";

import { packageIdentity, packageVersion, type ToolPolicy } from "@foreverworks/mcp-kit";
import type { WorkerHandler } from "@foreverworks/mcp-kit/worker";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../icons/icon-48.png", async () => {
  const { readFileSync: read } = await import("node:fs");
  return { default: read(new URL("../icons/icon-48.png", import.meta.url)) };
});

const YEAR = `<?xml version="1.0" encoding="utf-8"?><DataSet xmlns="https://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2026-10-16</PublishingDate></Header><Body><OrigCurrency>RON</OrigCurrency><Cube date="2026-10-16"><Rate currency="USD">4.3712</Rate><Rate currency="EUR">5.0910</Rate></Cube></Body></DataSet>`;

const INDEX = new URL("../src/index.ts", import.meta.url).href;

const post = (handler: WorkerHandler, body: unknown, from = "192.0.2.10"): Promise<Response> =>
  handler.fetch(
    new Request("https://mcp.example.com/bnr", {
      method: "POST",
      headers: { host: "mcp.example.com", "cf-connecting-ip": from, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
    }),
  );

describe("bnr on Workers", () => {
  const asked: string[] = [];
  let handler: WorkerHandler;
  let policy: ToolPolicy;

  beforeAll(async () => {
    vi.stubEnv("MCP_HTTP_PUBLIC_HOSTS", "mcp.example.com");
    vi.stubEnv("MCP_HTTP_PATH", "/bnr");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    handler = (await import("../src/worker.js")).default;
    policy = (await import("../src/mcp/policy.js")).POLICY;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // Stubbed for each test: the shared configuration takes every global stub back after one.
  beforeEach(() => {
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      asked.push(url.href);
      return url.origin === "https://curs.bnr.ro" ? new Response(YEAR, { headers: { "content-type": "text/xml" } }) : new Response("not found", { status: 404 });
    });
  });

  it("announces what the Node server reads from disk: its version, title, home page and icon", async () => {
    const answer = (await (await post(handler, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } })).json()) as {
      result: { serverInfo: unknown; instructions: string };
    };
    expect(answer.result.serverInfo).toEqual({ name: "bnr", version: packageVersion(INDEX), ...packageIdentity(INDEX), icons: [...packageIdentity(INDEX).icons] });
    expect(answer.result.instructions).toMatch(/^The National Bank of Romania's reference exchange rates/);
  });

  it("lists the tools the Node server lists, every one a read", async () => {
    const answer = (await (await post(handler, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })).json()) as { result: { tools: unknown[] } };
    expect(answer.result.tools).toEqual(JSON.parse(readFileSync(new URL("./tools.snapshot.json", import.meta.url), "utf8")));
    expect(Object.values(policy).every((rule) => rule.access === "read")).toBe(true);
  });

  it("reads a rate from BNR", async () => {
    const answer = (await (await post(handler, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "rate", arguments: { currency: "EUR", date: "2026-10-16" } } })).json()) as {
      result: { structuredContent: unknown };
    };
    expect(answer.result.structuredContent).toMatchObject({ ok: true, currency: "EUR", rate: "5.0910", published_on: "2026-10-16" });
    expect(asked.some((href) => href.startsWith("https://curs.bnr.ro/"))).toBe(true);
  });
});

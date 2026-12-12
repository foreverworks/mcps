/**
 * The Worker entry (src/worker.ts) as the Workers runtime loads it: its
 * variables in process.env before the module runs, its icon as bytes (the
 * bundle's Data rule, stood in for here), and requests through its `fetch`,
 * against a fake ANAF. scripts/workers-smoke.ts runs the real bundle in
 * workerd against the real ANAF.
 */
import { packageIdentity, packageVersion } from "@foreverworks/mcp-kit";
import type { WorkerHandler } from "@foreverworks/mcp-kit/worker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { instructionsFor } from "../src/mcp/instructions.js";
import { loadToolsets } from "../src/mcp/toolsets.js";
import { POLICY } from "../src/mcp/policy.js";
import { json, rawCompany } from "./fixtures.js";

vi.mock("../icons/icon-48.png", async () => {
  const { readFileSync: read } = await import("node:fs");
  return { default: read(new URL("../icons/icon-48.png", import.meta.url)) };
});

const INDEX = new URL("../src/index.ts", import.meta.url).href;
const PUBLIC = { MCP_HTTP_PUBLIC_HOSTS: "mcp.example.com", MCP_HTTP_PATH: "/anaf-efactura" };

/** The Worker as it loads with these variables: the module is evaluated afresh, the variables then put back. */
const load = async (env: Readonly<Record<string, string>>): Promise<WorkerHandler> => {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    return (await import("../src/worker.js")).default;
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
};

const post = (handler: WorkerHandler, body: unknown, from = "192.0.2.10"): Promise<Response> =>
  handler.fetch(
    new Request("https://mcp.example.com/anaf-efactura", {
      method: "POST",
      headers: { host: "mcp.example.com", "cf-connecting-ip": from, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
    }),
  );

const asked: string[] = [];
beforeEach(() => {
  asked.length = 0;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    asked.push(`${init?.method ?? "GET"} ${url.href}`);
    return url.host === "webservicesp.anaf.ro" ? json({ found: [rawCompany()], notFound: [] }) : new Response("not found", { status: 404 });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("anaf-efactura on Workers", () => {
  it("announces what the Node server reads from disk, and the instructions of a server with no grant", async () => {
    const handler = await load({ ...PUBLIC, ANAF_EFACTURA_TOOLSETS: "registry,documents" });
    const answer = (await (await post(handler, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } })).json()) as {
      result: { serverInfo: unknown; instructions: string };
    };
    expect(answer.result.serverInfo).toEqual({ name: "anaf-efactura", version: packageVersion(INDEX), ...packageIdentity(INDEX), icons: [...packageIdentity(INDEX).icons] });
    const { loaded, mode } = loadToolsets(POLICY, { ANAF_EFACTURA_TOOLSETS: "registry,documents" });
    expect(answer.result.instructions).toBe(instructionsFor(loaded, mode));
  });

  it("lists the seven tools of registry and documents, health included, every one a read", async () => {
    const handler = await load({ ...PUBLIC, ANAF_EFACTURA_TOOLSETS: "registry,documents" });
    const answer = (await (await post(handler, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })).json()) as { result: { tools: { name: string }[] } };
    expect(answer.result.tools.map((tool) => tool.name).toSorted()).toEqual(["build_invoice", "health", "invoice_pdf", "lookup_company", "parse_invoice", "validate_invoice", "verify_signature"]);
    const { policy } = loadToolsets(POLICY, { ANAF_EFACTURA_TOOLSETS: "registry,documents" });
    expect(Object.values(policy).every((rule) => rule.access === "read")).toBe(true);
  });

  it("looks a company up in ANAF's registry", async () => {
    const handler = await load({ ...PUBLIC, ANAF_EFACTURA_TOOLSETS: "registry,documents" });
    const answer = (await (await post(handler, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "lookup_company", arguments: { cifs: ["92345672"] } } })).json()) as {
      result: { content: { text: string }[] };
    };
    expect(JSON.parse(answer.result.content[0]?.text ?? "null")).toMatchObject({ companies: [{ name: "EXEMPLU DISTRIBUTIE SRL" }], notFound: [] });
    expect(asked.some((request) => request.startsWith("POST https://webservicesp.anaf.ro/"))).toBe(true);
  });

  it("does not start with a toolset that needs a grant, with every toolset (the variable unset), or with an outbox", async () => {
    await expect(load({ ...PUBLIC, ANAF_EFACTURA_TOOLSETS: "registry,documents,invoices" })).rejects.toThrow(/ANAF_EFACTURA_TOOLSETS=registry,documents/);
    await expect(load({ ...PUBLIC, ANAF_EFACTURA_TOOLSETS: "all" })).rejects.toThrow(/ANAF_EFACTURA_TOOLSETS=registry,documents/);
    await expect(load({ ...PUBLIC })).rejects.toThrow(/ANAF_EFACTURA_TOOLSETS=registry,documents/);
    await expect(load({ ...PUBLIC, ANAF_EFACTURA_TOOLSETS: "authorization" })).rejects.toThrow(/ANAF_EFACTURA_TOOLSETS=registry,documents/);
    await expect(load({ ...PUBLIC, ANAF_EFACTURA_TOOLSETS: "registry,documents", ANAF_DOWNLOADS_DIR: "/var/lib/outbox" })).rejects.toThrow(/ANAF_DOWNLOADS_DIR/);
  });
});

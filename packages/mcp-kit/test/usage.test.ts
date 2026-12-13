import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";

import type { ToolPolicy } from "../src/policy.js";
import type { AuditLine } from "../src/serve/guard.js";
import { clientLabelOf, datasetOf, helloOf, initializePoint, labelOf, makeUsage, toolCallPoint, USAGE_BINDING } from "../src/serve/usage.js";
import { serveWorker } from "../src/worker.js";

const ADDRESS = "192.0.2.77";
const BASE = { service: "rates", version: "1.2.3" };
const LINE: AuditLine = { svc: "rates", tool: "ping", client: "public", account: "work", access: "read", outcome: "ok", ms: 7 };

type Point = { indexes?: string[]; blobs?: (string | null)[]; doubles?: number[] };

describe("labels", () => {
  it("takes the first product token of a User-Agent, lower case, of a-z 0-9 . _ - at most 40 characters", () => {
    expect(clientLabelOf("claude-user/1.0 (+https://example.com/bot)")).toBe("claude-user");
    expect(clientLabelOf("Mozilla/5.0 (X11; Linux x86_64)")).toBe("mozilla");
    expect(clientLabelOf("node")).toBe("node");
    expect(clientLabelOf("A".repeat(100))).toBe("a".repeat(40));
    expect(clientLabelOf("(weird)/1")).toBe("weird");
    for (const none of [undefined, null, "", "   ", "///", "é/1"]) expect(clientLabelOf(none)).toBe("unknown");
  });

  it("cleans a name a client chose, to the same alphabet and a length of its own", () => {
    expect(labelOf("Visual Studio Code", 60)).toBe("visual-studio-code");
    expect(labelOf("x".repeat(200), 60)).toHaveLength(60);
    expect(labelOf("<script>alert(1)</script>", 60)).toBe("script-alert-1-script");
    expect(labelOf(42, 60)).toBe("unknown");
    expect(labelOf("!!!", 60)).toBe("unknown");
  });
});

describe("the data points", () => {
  it("lays a tool call out in the documented columns", () => {
    expect(toolCallPoint(BASE, LINE, "claude-user")).toEqual({
      indexes: ["rates"],
      blobs: ["tool_call", "ping", "read", "ok", "claude-user", null, null, null, "1.2.3"],
      doubles: [7],
    });
  });

  it("lays an initialize out in the same columns, with the call's own ones null and a duration of 0", () => {
    const message = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Claude Desktop", version: "1.2.3-beta" } } };
    const hello = helloOf(message)!;
    expect(hello).toEqual({ clientName: "claude-desktop", clientVersion: "1.2.3-beta", protocolVersion: "2025-11-25" });
    expect(helloOf([{ jsonrpc: "2.0", method: "ping" }, message])).toEqual(hello);
    const point = initializePoint(BASE, hello, "claude-user");
    expect(point).toEqual({
      indexes: ["rates"],
      blobs: ["initialize", null, null, null, "claude-user", "claude-desktop", "1.2.3-beta", "2025-11-25", "1.2.3"],
      doubles: [0],
    });
    expect(point.blobs).toHaveLength(toolCallPoint(BASE, LINE, "x").blobs.length);
  });

  it("reads no initialize from anything else, and an initialize with no clientInfo as unknown", () => {
    for (const body of [null, 1, "initialize", {}, { method: "tools/list" }, [], [{ method: "tools/call" }]]) expect(helloOf(body)).toBeUndefined();
    expect(helloOf({ method: "initialize" })).toEqual({ clientName: "unknown", clientVersion: "unknown", protocolVersion: "unknown" });
    expect(helloOf({ method: "initialize", params: { clientInfo: null } })).toMatchObject({ clientName: "unknown" });
  });

  it("holds no address, caller id, account or client name whatever a call carried", () => {
    const usage = makeUsage({ ...BASE, log: () => undefined });
    const written: Point[] = [];
    const request = usage.requestOf({ [USAGE_BINDING]: { writeDataPoint: (p: Point) => void written.push(p) } }, `claude-user/1.0 (+https://example.com; ${ADDRESS})`)!;
    usage.toolCall(LINE, { client: "public", usage: request });
    usage.initialize({ method: "initialize", params: { clientInfo: { name: "c", version: "1" } } }, request);
    expect(written).toHaveLength(2);
    for (const point of written) {
      expect(JSON.stringify(point)).not.toContain(ADDRESS);
      expect(JSON.stringify(point)).not.toContain("work");
      expect(JSON.stringify(point)).not.toContain("public");
    }
  });
});

describe("the binding", () => {
  it("is MCP_USAGE, read from the env it is handed, and nothing else is one", () => {
    const dataset = { writeDataPoint: () => undefined };
    expect(datasetOf({ [USAGE_BINDING]: dataset })).toBe(dataset);
    for (const env of [undefined, {}, { MCP_USAGE: undefined }, { MCP_USAGE: null }, { MCP_USAGE: "yes" }, { MCP_USAGE: {} }, { OTHER: dataset }]) expect(datasetOf(env)).toBeUndefined();
  });

  it("writes nothing when the Worker binds no dataset", () => {
    const usage = makeUsage({ ...BASE, log: () => undefined });
    const request = usage.requestOf({}, "node");
    expect(request).toBeUndefined();
    expect(() => usage.toolCall(LINE, { client: "public" })).not.toThrow();
    expect(() => usage.initialize({ method: "initialize" }, request)).not.toThrow();
  });

  it("drops a point whose write throws, and says so once", () => {
    const lines: string[] = [];
    const write = vi.fn((_point: Point) => {
      throw new TypeError("quota");
    });
    const usage = makeUsage({ ...BASE, log: (line) => lines.push(line) });
    const request = usage.requestOf({ [USAGE_BINDING]: { writeDataPoint: write } }, "node")!;
    for (let i = 0; i < 3; i += 1) usage.toolCall(LINE, { client: "public", usage: request });
    usage.initialize({ method: "initialize" }, request);
    expect(write).toHaveBeenCalledTimes(4);
    expect(lines).toEqual(["rates: writing to MCP_USAGE failed (TypeError: quota); further failures are not reported"]);
  });
});

describe("a Worker that binds a usage dataset", () => {
  const HOST = "rates.example.com";
  const register = (server: McpServer): void => {
    server.registerTool("ping", { description: "answers pong", inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: "pong" }] }));
  };
  const policy: ToolPolicy = { ping: { access: "read" } };
  const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test-client", version: "9.9" } } };
  const CALL = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ping", arguments: {} } };
  const env = { MCP_HTTP_PUBLIC_HOSTS: HOST };

  const call = (body: unknown) =>
    new Request(`https://${HOST}/mcp`, {
      method: "POST",
      headers: { host: HOST, "cf-connecting-ip": ADDRESS, "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "claude-user/1.0 (+https://example.com)" },
      body: JSON.stringify(body),
    });
  const worker = () => serveWorker({ name: "rates", version: "4.5.6", register, policy, env, log: () => undefined });

  it("writes one point per initialize and per tool call, in the documented columns, and none holds the caller's address", async () => {
    const written: Point[] = [];
    const bound = { MCP_USAGE: { writeDataPoint: (p: Point) => void written.push(p) } };
    const handler = worker();
    expect((await handler.fetch(call(INIT), bound)).status).toBe(200);
    expect((await handler.fetch(call(CALL), bound)).status).toBe(200);
    expect(written.map((p) => p.blobs?.[0])).toEqual(["initialize", "tool_call"]);
    expect(written[0]).toEqual({ indexes: ["rates"], blobs: ["initialize", null, null, null, "claude-user", "test-client", "9.9", "2025-11-25", "4.5.6"], doubles: [0] });
    expect(written[1]).toMatchObject({ indexes: ["rates"], blobs: ["tool_call", "ping", "read", "ok", "claude-user", null, null, null, "4.5.6"] });
    expect(written[1]!.doubles).toHaveLength(1);
    expect(JSON.stringify(written)).not.toContain(ADDRESS);
  });

  it("reads the binding at each request, so one bound later is used from then on", async () => {
    const written: Point[] = [];
    const handler = worker();
    await handler.fetch(call(CALL), {});
    await handler.fetch(call(CALL));
    expect(written).toEqual([]);
    await handler.fetch(call(CALL), { MCP_USAGE: { writeDataPoint: (p: Point) => void written.push(p) } });
    expect(written).toHaveLength(1);
  });

  it("writes nothing for a request the Worker refuses before the guard", async () => {
    const written: Point[] = [];
    const handler = worker();
    const refused = new Request(`https://${HOST}/elsewhere`, { method: "POST", headers: { host: HOST, "cf-connecting-ip": ADDRESS }, body: "{}" });
    expect((await handler.fetch(refused, { MCP_USAGE: { writeDataPoint: (p: Point) => void written.push(p) } })).status).toBe(404);
    expect(written).toEqual([]);
  });

  it("answers the same when the dataset throws", async () => {
    const lines: string[] = [];
    const handler = serveWorker({ name: "rates", version: "1", register, policy, env, log: (line) => lines.push(line) });
    const broken = {
      MCP_USAGE: {
        writeDataPoint: () => {
          throw new Error("unavailable");
        },
      },
    };
    const response = await handler.fetch(call(CALL), broken);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("pong");
    expect((await handler.fetch(call(INIT), broken)).status).toBe(200);
    expect(lines.filter((line) => line.includes("writing to MCP_USAGE failed"))).toHaveLength(1);
  });
});

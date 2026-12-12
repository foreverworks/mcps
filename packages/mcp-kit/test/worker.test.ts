/**
 * The Worker entry (worker.ts) driven as the Workers runtime drives it, by
 * calling its `fetch` with a Request, under Node. The answers it refuses with
 * are compared with the Node listener's for the same requests, byte for byte;
 * scripts/workers-smoke.ts runs a server's real bundle in workerd.
 */
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { PROGRESS_INTERVAL_MS, reportProgress } from "../src/call.js";
import { makePacer } from "../src/pacer.js";
import { type PacerNamespace, UpstreamPacer } from "../src/sharedPacer.js";
import { identityOf, versionOf } from "../src/identity.js";
import { packageIdentity } from "../src/packageIdentity.js";
import type { ToolPolicy } from "../src/policy.js";
import { serve, type Served } from "../src/serve.js";
import { testClient } from "../src/smoke.js";
import { isUnmetered, unmeteredFrom } from "../src/serve/unmetered.js";
import { type RateLimit, serveWorker, type WorkerEnv, type WorkerHandler, workerConfigFrom } from "../src/worker.js";

const HOST = "mcp.example.com";
const URL_OF = `https://${HOST}/bnr`;
const TOKEN = "unmetered-token-for-tests-0001";
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");

const register = (server: McpServer): void => {
  server.registerTool("ping", { description: "answers pong", inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: "pong" }] }));
  server.registerTool("count", { description: "counts to three, reporting each step", inputSchema: { slow: z.boolean().optional() } }, async ({ slow }) => {
    for (const step of [1, 2, 3]) {
      reportProgress(step, 3);
      await new Promise((resolve) => setTimeout(resolve, PROGRESS_INTERVAL_MS + 20));
    }
    if (slow === true) await new Promise((resolve) => setTimeout(resolve, 5_000));
    return { content: [{ type: "text" as const, text: "three" }] };
  });
};
const policy: ToolPolicy = { ping: { access: "read" }, count: { access: "read" } };

const BASE_ENV = {
  MCP_HTTP_PUBLIC_HOSTS: HOST,
  MCP_HTTP_PATH: "/bnr",
  MCP_HTTP_RATE: "0.01/6",
  MCP_HTTP_MAX_BODY: "2048",
  MCP_HTTP_SHARED_EGRESS: "198.51.100.0/24",
  MCP_HTTP_SHARED_RATE: "0.01/4",
  MCP_HTTP_UNMETERED_TOKEN_SHA256: DIGEST,
};

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } };

type Answer = { readonly status: number; readonly contentType: string | null; readonly retryAfter: string | null; readonly body: string };

/** A request as Cloudflare hands it to the Worker. */
const workerRequest = (options: { readonly from?: string; readonly host?: string; readonly path?: string; readonly method?: string; readonly body?: string; readonly headers?: Record<string, string> } = {}): Request =>
  new Request(`https://${options.host ?? HOST}${options.path ?? "/bnr"}`, {
    method: options.method ?? "POST",
    headers: {
      host: options.host ?? HOST,
      "cf-connecting-ip": options.from ?? "192.0.2.10",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...options.headers,
    },
    ...(options.body === undefined || (options.method ?? "POST") === "GET" ? {} : { body: options.body }),
  });

const answerOf = async (response: Response): Promise<Answer> => ({
  status: response.status,
  contentType: response.headers.get("content-type"),
  retryAfter: response.headers.get("retry-after"),
  body: await response.text(),
});

/** The same request to the Node listener, the caller's address in the header a proxy would set. */
const nodeAnswer = (port: number, options: { readonly from?: string; readonly host?: string; readonly path?: string; readonly method?: string; readonly body?: string; readonly headers?: Record<string, string> } = {}): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const headers = {
      host: options.host ?? HOST,
      "x-caller": options.from ?? "192.0.2.10",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...options.headers,
    };
    const req = httpRequest({ host: "127.0.0.1", port, path: options.path ?? "/bnr", method: options.method ?? "POST", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          contentType: res.headers["content-type"] ?? null,
          retryAfter: (res.headers["retry-after"] as string | undefined) ?? null,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    req.end(options.body ?? "");
  });

describe("serveWorker, refusing to start", () => {
  const start = (env: Record<string, string>, extra: Partial<Parameters<typeof serveWorker>[0]> = {}) => () =>
    serveWorker({ name: "rates", version: "0.0.0", register, policy, env, log: () => undefined, ...extra });

  it("serves a public server only, and says how its variables reach it", () => {
    expect(start({})).toThrow(/MCP_HTTP_PUBLIC_HOSTS is not set.*nodejs_compat/);
    expect(start({ ...BASE_ENV, MCP_HTTP_OAUTH_ISSUER: "https://auth.example.com" })).toThrow(/a Worker serves only a public server/);
    expect(start({ ...BASE_ENV, MCP_HTTP_TOKEN_FILE: "/run/token" })).toThrow(/MCP_HTTP_PUBLIC_HOSTS and MCP_HTTP_TOKEN_FILE are both set/);
    expect(start({ ...BASE_ENV, MCP_FILE_ROOTS: "/srv" })).toThrow(/MCP_FILE_ROOTS are both set/);
  });

  it("refuses what the Node listener refuses, and what only Node can honour", () => {
    expect(start({ ...BASE_ENV, MCP_HTTP_PATH: "/bnr/" })).toThrow(/MCP_HTTP_PATH "\/bnr\/" is not a path/);
    expect(start({ ...BASE_ENV, MCP_HTTP_SHARED_EGRESS: "" })).toThrow(/MCP_HTTP_SHARED_RATE is set without MCP_HTTP_SHARED_EGRESS/);
    expect(start({ ...BASE_ENV, MCP_HTTP_CLIENT_IP_HEADER: "x-forwarded-for" })).toThrow(/on Workers the caller is the address Cloudflare puts in cf-connecting-ip/);
    expect(start({ ...BASE_ENV, MCP_HTTP_CLIENT_IP_HEADER: "CF-Connecting-IP" })).not.toThrow();
    expect(start({ ...BASE_ENV, MCP_HTTP_RATE_LIMIT_PERIOD: "30" })).toThrow(/MCP_HTTP_RATE_LIMIT_PERIOD "30" is not 10 or 60/);
    expect(start({ ...BASE_ENV, MCP_HTTP_UNMETERED_TOKEN_SHA256: "abc" })).toThrow(/is not a SHA-256 digest/);
  });

  it("refuses a tool that is not a read, under either public client name", () => {
    const writes = { ...policy, ping: { access: "write" as const } };
    expect(start(BASE_ENV, { policy: writes })).toThrow(/only read tools may run there; ping \(write\) could/);
    // A ceiling for `public` alone leaves the unmetered client free to write: refused while unmetered tokens are set.
    expect(start({ ...BASE_ENV, MCP_CLIENT_MAX_ACCESS: "public=read" }, { policy: writes })).toThrow(/ping \(write\) could/);
    expect(start({ ...BASE_ENV, MCP_CLIENT_MAX_ACCESS: "public=read,public-unmetered=read" }, { policy: writes })).not.toThrow();
    const { MCP_HTTP_UNMETERED_TOKEN_SHA256: _unmetered, ...metered } = BASE_ENV;
    expect(start({ ...metered, MCP_CLIENT_MAX_ACCESS: "public=read" }, { policy: writes })).not.toThrow();
  });

  it("reads the configuration it is given once: the path, the limits, the caller header", () => {
    const config = workerConfigFrom({ ...BASE_ENV, MCP_HTTP_RATE_LIMIT_PERIOD: "10" });
    expect(config).toMatchObject({ path: "/bnr", door: { hosts: [{ name: HOST, port: 443 }], clientIpHeader: "cf-connecting-ip" }, ratePeriodSec: 10 });
    expect(config.limits).toMatchObject({ ratePerSec: 0.01, burst: 6, maxBodyBytes: 2048 });
  });
});

describe("serveWorker, answering as the Node listener does", () => {
  let node: Served;
  const audit: string[] = [];
  const workerAudit: string[] = [];
  let worker: WorkerHandler;

  beforeAll(async () => {
    node = await serve({ name: "rates", version: "0.0.0", register, policy, env: { ...BASE_ENV, MCP_HTTP_PORT: "0", MCP_HTTP_CLIENT_IP_HEADER: "x-caller" }, log: (line) => audit.push(line) });
    worker = serveWorker({ name: "rates", version: "0.0.0", register, policy, env: BASE_ENV, log: (line) => workerAudit.push(line) });
  });

  afterAll(() => node.close());

  const both = async (options: Parameters<typeof workerRequest>[0]): Promise<readonly [Answer, Answer]> => [await answerOf(await worker.fetch(workerRequest(options))), await nodeAnswer(node.port ?? 0, options)];

  it.each([
    ["a wrong host", { host: "evil.example" }, 421, "wrong host\n"],
    ["a public host on another port", { host: `${HOST}:8443` }, 421, "wrong host\n"],
    ["a wrong path", { path: "/mcp", body: JSON.stringify(INIT) }, 404, "not found\n"],
    ["a GET", { method: "GET" }, 405, "stateless server: POST only\n"],
    ["a CORS preflight", { method: "OPTIONS", headers: { origin: "https://page.example", "access-control-request-method": "POST" } }, 405, "stateless server: POST only\n"],
    ["an empty body", { from: "192.0.2.41", body: "" }, 400, "not JSON\n"],
    ["a body that is not JSON", { from: "192.0.2.42", body: "{" }, 400, "not JSON\n"],
    ["a body that starts with a byte order mark", { from: "192.0.2.43", body: `﻿${JSON.stringify(INIT)}` }, 400, "not JSON\n"],
    ["a body larger than the limit", { from: "192.0.2.44", body: JSON.stringify({ ...INIT, pad: "x".repeat(4096) }) }, 413, "body larger than 2048 bytes\n"],
  ] as const)("refuses %s with the same answer", async (_what, options, status, body) => {
    const [fromWorker, fromNode] = await both(options);
    expect(fromWorker).toEqual({ status, contentType: "text/plain; charset=utf-8", retryAfter: null, body });
    expect(fromNode).toEqual(fromWorker);
  });

  it("refuses a caller over its rate with the same 429 and Retry-After, and lets another through", async () => {
    const statuses = async (handler: () => Promise<Answer>): Promise<readonly Answer[]> => Promise.all(Array.from({ length: 8 }, handler));
    const options = { from: "203.0.113.5", body: JSON.stringify(INIT) };
    const fromWorker = await statuses(async () => answerOf(await worker.fetch(workerRequest(options))));
    const fromNode = await statuses(() => nodeAnswer(node.port ?? 0, options));
    for (const answers of [fromWorker, fromNode]) {
      expect(answers.filter((a) => a.status === 200)).toHaveLength(6);
      expect(answers.filter((a) => a.status === 429)).toHaveLength(2);
    }
    const refused = (answers: readonly Answer[]): Answer | undefined => answers.find((a) => a.status === 429);
    expect(refused(fromWorker)).toEqual({ status: 429, contentType: "text/plain; charset=utf-8", retryAfter: "100", body: "too many requests\n" });
    expect(refused(fromNode)).toEqual(refused(fromWorker));
    expect((await worker.fetch(workerRequest({ from: "203.0.113.6", body: JSON.stringify(INIT) }))).status).toBe(200);
  });

  it("counts an IPv6 caller as its /64, and a shared range's callers together", async () => {
    const v6 = await Promise.all(Array.from({ length: 7 }, (_, i) => worker.fetch(workerRequest({ from: `2001:db8:1:2::${i + 1}`, body: JSON.stringify(INIT) }))));
    expect(v6.map((r) => r.status)).toContain(429);
    const shared = await Promise.all(Array.from({ length: 5 }, (_, i) => worker.fetch(workerRequest({ from: `198.51.100.${i + 1}`, body: JSON.stringify(INIT) }))));
    expect(shared.map((r) => r.status).filter((s) => s === 429)).toHaveLength(1);
  });

  it("lets an unmetered token past the rate and nothing else, and audits it as public-unmetered", async () => {
    const bearer = { authorization: `Bearer ${TOKEN}` };
    const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ping", arguments: {} } };
    const answers = await Promise.all(Array.from({ length: 10 }, () => worker.fetch(workerRequest({ from: "203.0.113.20", body: JSON.stringify(call), headers: bearer }))));
    expect(answers.map((r) => r.status)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(workerAudit.map((line) => JSON.parse(line.replace(/^audit /, "")) as { client: string }).filter((line) => line.client === "public-unmetered")).toHaveLength(10);
    // The Node listener alike.
    const fromNode = await Promise.all(Array.from({ length: 10 }, () => nodeAnswer(node.port ?? 0, { from: "203.0.113.21", body: JSON.stringify(call), headers: bearer })));
    expect(fromNode.map((a) => a.status)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(audit.filter((line) => line.includes('"client":"public-unmetered"'))).toHaveLength(10);
    // Still held to the host and the route, and a wrong token is a public caller like any other.
    expect((await worker.fetch(workerRequest({ host: "evil.example", headers: bearer, body: "{}" }))).status).toBe(421);
    const wrong = await Promise.all(Array.from({ length: 8 }, () => worker.fetch(workerRequest({ from: "203.0.113.22", body: JSON.stringify(call), headers: { authorization: "Bearer not-the-token" } }))));
    expect(wrong.map((r) => r.status)).toContain(429);
  });

  it.each(["legacy", "modern"] as const)("serves initialize, tools/list and tools/call, protocol %s", async (era) => {
    const client = testClient("test-client", era);
    const from = era === "modern" ? "192.0.2.61" : "192.0.2.60";
    const fetchVia = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);
      request.headers.set("cf-connecting-ip", from);
      return worker.fetch(request);
    };
    await client.connect(new StreamableHTTPClientTransport(new URL(URL_OF), { fetch: fetchVia }));
    expect(client.getNegotiatedProtocolVersion()).toBe(era === "modern" ? "2026-07-28" : "2025-11-25");
    expect(client.getServerVersion()).toMatchObject({ name: "rates", version: "0.0.0" });
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["count", "ping"]);
    expect(await client.callTool({ name: "ping", arguments: {} })).toMatchObject({ content: [{ type: "text", text: "pong" }] });
    const progress: number[] = [];
    expect(await client.callTool({ name: "count", arguments: {} }, { onprogress: (p) => void progress.push(p.progress) })).toMatchObject({ content: [{ type: "text", text: "three" }] });
    expect(progress).toEqual([1, 2, 3]);
    await client.close();
  });
});

describe("serveWorker, with Cloudflare's Rate Limiting bindings", () => {
  const keys: { caller: string[]; shared: string[] } = { caller: [], shared: [] };
  const binding = (into: string[], allow: number): RateLimit => ({
    limit: async ({ key }) => {
      into.push(key);
      return { success: into.filter((k) => k === key).length <= allow };
    },
  });
  const env: WorkerEnv = { MCP_RATE_LIMITER: binding(keys.caller, 2), MCP_SHARED_RATE_LIMITER: binding(keys.shared, 3) };

  it("asks the binding for the caller's kind, by its key, and answers 429 with the binding's period", async () => {
    const worker = serveWorker({ name: "rates", version: "0.0.0", register, policy, env: { ...BASE_ENV, MCP_HTTP_RATE_LIMIT_PERIOD: "10" }, log: () => undefined });
    const send = (from: string, headers: Record<string, string> = {}) => worker.fetch(workerRequest({ from, body: JSON.stringify(INIT), headers }), env);
    expect((await Promise.all([send("192.0.2.80"), send("192.0.2.80"), send("192.0.2.80")])).map((r) => r.status)).toEqual([200, 200, 429]);
    const refused = await answerOf(await send("192.0.2.80"));
    expect(refused).toEqual({ status: 429, contentType: "text/plain; charset=utf-8", retryAfter: "10", body: "too many requests\n" });
    await send("2001:db8:5:6::1");
    await send("198.51.100.9");
    await send("198.51.100.10");
    expect(keys.caller).toEqual(["192.0.2.80", "192.0.2.80", "192.0.2.80", "192.0.2.80", "2001:db8:5:6::/64"]);
    expect(keys.shared).toEqual(["198.51.100.0/24", "198.51.100.0/24"]);
    // An unmetered token asks no binding.
    expect((await send("192.0.2.80", { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    expect(keys.caller).toHaveLength(5);
  });

  it("answers 500 when a binding's name holds something else", async () => {
    const worker = serveWorker({ name: "rates", version: "0.0.0", register, policy, env: BASE_ENV, log: () => undefined });
    const answer = await answerOf(await worker.fetch(workerRequest({ from: "192.0.2.90", body: JSON.stringify(INIT) }), { MCP_RATE_LIMITER: "100/60" } as unknown as WorkerEnv));
    expect(answer).toEqual({ status: 500, contentType: "text/plain; charset=utf-8", retryAfter: null, body: "internal error\n" });
  });
});

describe("serveWorker, handing its bindings to the server's own data", () => {
  it("calls bind with the request's env before answering, and answers 500 when bind throws", async () => {
    const seen: WorkerEnv[] = [];
    const contexts: unknown[] = [];
    const worker = serveWorker({
      name: "rates",
      version: "0.0.0",
      register,
      policy,
      env: BASE_ENV,
      log: () => undefined,
      bind: (env, ctx) => {
        seen.push(env);
        contexts.push(ctx);
        if (env["BREAK"] === true) throw new Error("MCP_DATA is not bound");
      },
    });
    const env: WorkerEnv = { MCP_DATA: { get: async () => null } };
    const ok = await answerOf(await worker.fetch(workerRequest({ from: "192.0.2.91", body: JSON.stringify(INIT) }), env));
    expect(ok.status).toBe(200);
    expect(seen).toEqual([env]);
    expect(contexts).toEqual([undefined]);
    const context = { waitUntil: () => undefined };
    await worker.fetch(workerRequest({ from: "192.0.2.93", body: JSON.stringify(INIT) }), env, context);
    expect(contexts[1]).toBe(context);
    const broken = await answerOf(await worker.fetch(workerRequest({ from: "192.0.2.92", body: JSON.stringify(INIT) }), { BREAK: true }));
    expect(broken).toEqual({ status: 500, contentType: "text/plain; charset=utf-8", retryAfter: null, body: "internal error\n" });
  });
});

describe("serveWorker, with the shared pacer's binding", () => {
  // Made when the server is built, as a server's composition makes its pacers.
  const pace = makePacer(80, { key: "upstream" });
  const started: number[] = [];
  const paced = (server: McpServer): void => {
    server.registerTool("upstream", { description: "one paced call", inputSchema: {} }, async () => {
      await pace(async () => void started.push(performance.now()));
      return { content: [{ type: "text" as const, text: "done" }] };
    });
  };
  const object = new UpstreamPacer();
  const asked: string[] = [];
  const MCP_PACER: PacerNamespace = { idFromName: (name) => (asked.push(name), name), get: () => ({ fetch: (input, init) => object.fetch(new Request(input, init)) }) };
  const call = (worker: WorkerHandler, env: WorkerEnv | undefined, id: number): Promise<Response> =>
    worker.fetch(workerRequest({ from: `192.0.2.${100 + id}`, body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "upstream", arguments: {} } }) }), env);

  it("takes each keyed pacer's turns from the upstream's object across workers, and each says so once", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Two handlers with one binding stand for two isolates of a Worker.
    const isolates = [0, 1].map(() => serveWorker({ name: "rates", version: "0.0.0", register: paced, policy: { upstream: { access: "read" } }, env: BASE_ENV, log: () => undefined }));
    const env: WorkerEnv = { MCP_PACER };
    const answers = await Promise.all([0, 1, 2, 3].map((n) => call(isolates[n % 2]!, env, n)));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200]);
    const starts = [...started].sort((a, b) => a - b);
    // A timer may fire a millisecond before the clock the slots are counted in turns over.
    const gaps = starts.slice(1).map((at, i) => at - starts[i]!);
    expect(gaps.every((gap) => gap >= 78), `starts ${gaps.map((gap) => gap.toFixed(1)).join(", ")} ms apart`).toBe(true);
    expect(new Set(asked)).toEqual(new Set(["upstream"]));
    expect(logged.mock.calls.filter(([line]) => String(line) === "rates: calls to upstream are paced across every isolate through MCP_PACER")).toHaveLength(2);
    logged.mockRestore();
  });

  it("paces in the isolate alone without the binding, says so, and answers 500 for a binding that is not a namespace", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const worker = serveWorker({ name: "rates", version: "0.0.0", register: paced, policy: { upstream: { access: "read" } }, env: BASE_ENV, log: () => undefined });
    expect((await call(worker, {}, 10)).status).toBe(200);
    expect(logged.mock.calls.some(([line]) => /MCP_PACER is not bound, so this isolate paces its calls to upstream on its own/.test(String(line)))).toBe(true);
    const wrong = await answerOf(await call(worker, { MCP_PACER: "upstream" }, 11));
    expect(wrong.status).toBe(500);
    logged.mockRestore();
  });
});

describe("serveWorker, out of time", () => {
  it("answers 504 when the call does not answer within MCP_HTTP_TIMEOUT_MS", async () => {
    const worker = serveWorker({ name: "rates", version: "0.0.0", register, policy, env: { ...BASE_ENV, MCP_HTTP_TIMEOUT_MS: "200" }, log: () => undefined });
    const call = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "count", arguments: { slow: true } } };
    const answer = await answerOf(await worker.fetch(workerRequest({ from: "192.0.2.95", body: JSON.stringify(call) })));
    expect(answer).toEqual({ status: 504, contentType: "text/plain; charset=utf-8", retryAfter: null, body: "no answer within 200 ms\n" });
  });
});

describe("serveWorker, the host", () => {
  it("answers the listed names only: no loopback name is a Worker's, whatever its port", async () => {
    const worker = serveWorker({ name: "rates", version: "0.0.0", register, policy, env: { ...BASE_ENV, MCP_HTTP_ALLOWED_HOSTS: "internal.example.com" }, log: () => undefined });
    for (const host of ["localhost:0", "127.0.0.1:0", "localhost", "127.0.0.1", "[::1]:0"]) {
      expect((await answerOf(await worker.fetch(workerRequest({ host, from: "192.0.2.97", body: JSON.stringify(INIT) })))).status, host).toBe(421);
    }
    expect((await worker.fetch(workerRequest({ host: "internal.example.com", from: "192.0.2.97", body: JSON.stringify(INIT) }))).status).toBe(200);
    expect((await worker.fetch(workerRequest({ host: `${HOST}:443`, from: "192.0.2.97", body: JSON.stringify(INIT) }))).status).toBe(200);
  });
});

describe("serveWorker, a stream out of time", () => {
  it("ends an SSE answer when MCP_HTTP_TIMEOUT_MS runs out after it started, as the Node listener does", async () => {
    const worker = serveWorker({ name: "rates", version: "0.0.0", register, policy, env: { ...BASE_ENV, MCP_HTTP_TIMEOUT_MS: "400" }, log: () => undefined });
    const call = { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "count", arguments: {}, _meta: { progressToken: 7 } } };
    const response = await worker.fetch(workerRequest({ from: "192.0.2.96", body: JSON.stringify(call) }));
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const started = Date.now();
    const text = await response.text();
    // The first progress came through, the call's three steps take over 750 ms, and the stream ended at the limit without the result.
    expect(text).toContain('"progress":1');
    expect(text).not.toContain('"text":"three"');
    expect(Date.now() - started).toBeLessThan(700);
  });

  it("keeps an SSE answer that ends within the limit whole", async () => {
    const worker = serveWorker({ name: "rates", version: "0.0.0", register, policy, env: { ...BASE_ENV, MCP_HTTP_TIMEOUT_MS: "5000" }, log: () => undefined });
    const call = { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "count", arguments: {}, _meta: { progressToken: 8 } } };
    const text = await (await worker.fetch(workerRequest({ from: "192.0.2.98", body: JSON.stringify(call) }))).text();
    expect(text).toContain('"progress":3');
    expect(text).toContain('"text":"three"');
  });
});

describe("unmetered tokens", () => {
  it("reads hex digests, and refuses anything else", () => {
    expect(unmeteredFrom(` ${DIGEST.toUpperCase()} ,`)).toHaveLength(1);
    expect(() => unmeteredFrom(",")).toThrow(/names no digest/);
    expect(() => unmeteredFrom(`${DIGEST}0`)).toThrow(/is not a SHA-256 digest/);
  });

  it("matches the bearer token whose digest is listed, and nothing else", async () => {
    const digests = unmeteredFrom(`${"0".repeat(64)},${DIGEST}`);
    expect(await isUnmetered(`Bearer ${TOKEN}`, digests)).toBe(true);
    expect(await isUnmetered(`Bearer ${TOKEN}x`, digests)).toBe(false);
    expect(await isUnmetered(TOKEN, digests)).toBe(false);
    expect(await isUnmetered("Bearer ", digests)).toBe(false);
    expect(await isUnmetered(undefined, digests)).toBe(false);
    expect(await isUnmetered(`Bearer ${TOKEN}`, [])).toBe(false);
  });
});

describe("identity given as values", () => {
  it("is what packageIdentity and packageVersion read from disk", async () => {
    const { readFileSync } = await import("node:fs");
    const entry = new URL("../src/index.ts", import.meta.url).href;
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as unknown;
    expect(versionOf(pkg, "of the kit")).toMatch(/^\d+\.\d+\.\d+/);
    // The kit has no title or icon of its own: a server's are compared in its own Worker test.
    expect(() => identityOf(pkg, new Uint8Array(), "of the kit")).toThrow("no mcp.title in the package.json of the kit");
    expect(() => packageIdentity(entry)).toThrow(`no mcp.title in the package.json beside ${entry}`);
  });
});

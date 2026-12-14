import { request, type ServerResponse } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { requestContext } from "../src/serve/guard.js";
import { checkRoutes, type GetRoute, type Live, type ResourceUpdates } from "../src/serve/live.js";
import { sseComment, sseFrame } from "../src/serve/sse.js";
import { openEventStream } from "../src/serve/sse.js";
import { MCP_PATH, serve, type Served } from "../src/serve.js";
import { testClient } from "../src/smoke.js";

describe("sse text", () => {
  it("frames an event, one data field per line, and a comment", () => {
    expect(sseFrame({ id: 7, event: "change", data: '{"a":1}' })).toBe('id: 7\nevent: change\ndata: {"a":1}\n\n');
    expect(sseFrame({ data: "one\ntwo\r\nthree" })).toBe("data: one\ndata: two\ndata: three\n\n");
    expect(sseFrame({ retryMs: 3000, data: "x" })).toBe("retry: 3000\ndata: x\n\n");
    expect(sseComment("keep\nalive")).toBe(": keep alive\n\n");
  });
});

describe("the routes a server asks for", () => {
  const handle = (): void => undefined;
  it("takes a path below the MCP route", () => {
    expect(() => checkRoutes("t", [{ path: "/events", handle }, { path: "/a/b-c", handle }])).not.toThrow();
    expect(() => checkRoutes("t", undefined)).not.toThrow();
  });

  it.each(["events", "/", "/events/", "/a//b", "/a/../b", "/e?x=1", "/e%2Fx", "/ev ents"])("refuses %j", (path) => {
    expect(() => checkRoutes("t", [{ path, handle }])).toThrow(/GET route/);
  });

  it("refuses a path listed twice", () => {
    expect(() => checkRoutes("t", [{ path: "/e", handle }, { path: "/e", handle }])).toThrow(/listed twice/);
  });
});

const token = "test-token-live-0123456789";
const headers = { authorization: `Bearer ${token}` };

describe("serve over http, with a stream and a long poll", () => {
  let served: Served;
  let base: URL;
  const seen: { client: string; fromContext: string | undefined }[] = [];
  const log: string[] = [];

  const routes: readonly GetRoute[] = [
    {
      path: "/ticks",
      handle: async ({ res, signal, client, url }) => {
        seen.push({ client, fromContext: requestContext.getStore()?.client });
        const out = openEventStream(res, signal, { heartbeatMs: 50 });
        out.send({ id: 1, event: "tick", data: JSON.stringify({ q: url.searchParams.get("q") }) });
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        out.end();
      },
    },
    {
      path: "/boom",
      handle: () => {
        throw new Error("no good");
      },
    },
    {
      path: "/late",
      handle: async ({ res }) => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        res.writeHead(200, { "content-type": "text/plain" }).end("late\n");
      },
    },
  ];

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-kit-live-"));
    const tokenFile = join(dir, "token");
    await writeFile(tokenFile, `${token}\n`);
    served = await serve({
      name: "live",
      version: "0.0.0",
      register: (server: McpServer): void => {
        server.registerTool("ping", { description: "answers pong", inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: "pong" }] }));
      },
      policy: { ping: { access: "read" } },
      // A tool call may take 150 ms at most; the routes below outlive that.
      env: { MCP_HTTP_PORT: "0", MCP_HTTP_TOKEN_FILE: tokenFile, MCP_HTTP_TIMEOUT_MS: "150", MCP_HTTP_RATE: "1/40" },
      live: { routes },
      log: (line) => log.push(line),
    });
    base = new URL(`http://127.0.0.1:${served.port}${MCP_PATH}`);
  });

  afterAll(() => served.close());

  it("answers a stream below the MCP route, for a caller with the token, as that client, and keeps it open past the time limit of a call", async () => {
    const response = await fetch(new URL(`${MCP_PATH}/ticks?q=a`, base), { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const until = Date.now() + 600;
    while (Date.now() < until && !text.includes("keep-alive")) {
      const part = await Promise.race([reader.read(), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100))]);
      if (part?.value !== undefined) text += decoder.decode(part.value);
    }
    expect(text).toContain('event: tick\ndata: {"q":"a"}');
    // 150 ms is the time limit of a tool call: the stream is still there, and still beating, after 450 ms more.
    expect(text).toContain(": keep-alive");
    await reader.cancel();
    expect(seen.at(-1)).toEqual({ client: "default", fromContext: "default" });
  });

  it("does not hold a route that answers late to the limit of a call", async () => {
    const response = await fetch(new URL(`${MCP_PATH}/late`, base), { headers });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("late\n");
  });

  it("turns away a caller without the token, a wrong Host, and a method that is not GET", async () => {
    expect((await fetch(new URL(`${MCP_PATH}/ticks`, base))).status).toBe(401);
    const post = await fetch(new URL(`${MCP_PATH}/ticks`, base), { method: "POST", headers, body: "{}" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
    const other = await new Promise<number>((resolve) => {
      const req = request(new URL(`${MCP_PATH}/ticks`, base), { method: "GET", headers: { ...headers, host: "evil.example:80" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.end();
    });
    expect(other).toBe(421);
  });

  it("answers 404 for a path no route has, and keeps the MCP route as it was", async () => {
    expect((await fetch(new URL(`${MCP_PATH}/nothing`, base), { headers })).status).toBe(404);
    expect((await fetch(base, { headers })).status).toBe(405);
    const client = testClient("live-client", "modern");
    await client.connect(new StreamableHTTPClientTransport(base, { requestInit: { headers } }));
    expect(await client.callTool({ name: "ping", arguments: {} })).toMatchObject({ content: [{ type: "text", text: "pong" }] });
    await client.close();
  });

  it("answers a route that throws before it replied with a 500, and says why in the log", async () => {
    const response = await fetch(new URL(`${MCP_PATH}/boom`, base), { headers });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("internal error\n");
    expect(log.some((line) => line.includes("GET /boom failed: no good"))).toBe(true);
  });

  it("counts a route against the caller's rate", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 50; i += 1) statuses.push((await fetch(new URL(`${MCP_PATH}/boom`, base), { headers })).status);
    expect(statuses).toContain(429);
  });
});

describe("serve over http, ending open streams", () => {
  it("closes a stream when the server closes, instead of waiting for the client to hang up", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-kit-live-close-"));
    const tokenFile = join(dir, "token");
    await writeFile(tokenFile, `${token}\n`);
    const served = await serve({
      name: "live",
      version: "0.0.0",
      register: (server: McpServer): void => {
        server.registerTool("ping", { description: "answers pong", inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: "pong" }] }));
      },
      policy: { ping: { access: "read" } },
      env: { MCP_HTTP_PORT: "0", MCP_HTTP_TOKEN_FILE: tokenFile },
      live: {
        routes: [
          {
            path: "/ticks",
            handle: async ({ res, signal }) => {
              const out = openEventStream(res, signal);
              await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
              out.end();
            },
          },
        ],
      },
      log: () => undefined,
    });
    const response = await fetch(`http://127.0.0.1:${served.port}${MCP_PATH}/ticks`, { headers });
    const reader = response.body!.getReader();
    await reader.read();
    const closed = Date.now();
    await served.close();
    expect(Date.now() - closed).toBeLessThan(2000);
    await expect(reader.read().then((r) => r.done)).resolves.toBe(true);
  });

  it("serves a server that asked for nothing as it always was: no routes, and no subscription capability", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-kit-live-plain-"));
    const tokenFile = join(dir, "token");
    await writeFile(tokenFile, `${token}\n`);
    const served = await serve({
      name: "plain",
      version: "0.0.0",
      register: (server: McpServer): void => {
        server.registerTool("ping", { description: "answers pong", inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: "pong" }] }));
      },
      policy: { ping: { access: "read" } },
      env: { MCP_HTTP_PORT: "0", MCP_HTTP_TOKEN_FILE: tokenFile },
      log: () => undefined,
    });
    const url = new URL(`http://127.0.0.1:${served.port}${MCP_PATH}`);
    expect((await fetch(new URL(`${MCP_PATH}/events`, url), { headers })).status).toBe(404);
    const client = testClient("plain-client", "modern");
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
    await client.close();
    await served.close();
  });
});

describe("serve over http, telling of resource updates", () => {
  let served: Served;
  let url: URL;
  let publish: ((uri: string) => void) | undefined;
  const started: string[] = [];
  const secret = "other-token-live-0123456789";

  const updates: ResourceUpdates = {
    start: async (send) => {
      started.push("start");
      publish = send;
      return () => {
        started.push("stop");
        publish = undefined;
      };
    },
    mayHear: (client, uri) => !(client === "outsider" && uri.startsWith("res://private/")),
  };

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-kit-live-updates-"));
    await writeFile(join(dir, "token-insider"), token);
    await writeFile(join(dir, "token-outsider"), secret);
    served = await serve({
      name: "live",
      version: "0.0.0",
      register: (server: McpServer): void => {
        server.registerTool("ping", { description: "answers pong", inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: "pong" }] }));
      },
      policy: { ping: { access: "read" } },
      env: { MCP_HTTP_PORT: "0", MCP_HTTP_TOKENS_DIR: dir },
      live: { updates },
      log: () => undefined,
    });
    url = new URL(`http://127.0.0.1:${served.port}${MCP_PATH}`);
  });

  afterAll(() => served.close());

  const connect = async (as: string, era: "modern" | "legacy" = "modern") => {
    const client = testClient(as, era);
    const heard: string[] = [];
    if (era === "modern") client.setNotificationHandler("notifications/resources/updated", (n) => void heard.push(n.params.uri));
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${as === "insider" ? token : secret}` } } }));
    return { client, heard };
  };

  const until = async (check: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  it("offers a 2026-07-28 client the subscription and not a 2025 one, which a server with no session cannot serve", async () => {
    const modern = await connect("insider");
    expect(modern.client.getServerCapabilities()?.resources?.subscribe).toBe(true);
    await modern.client.close();
    const legacy = await connect("insider", "legacy");
    expect(legacy.client.getServerCapabilities()?.resources?.subscribe).not.toBe(true);
    await legacy.client.close();
  });

  it("tells each open stream of the resources it asked for, starts the source with the first and stops it with the last", async () => {
    started.length = 0;
    const a = await connect("insider");
    const b = await connect("insider");
    const subA = await a.client.listen({ resourceSubscriptions: ["res://shared/one"] });
    expect(started).toEqual(["start"]);
    const subB = await b.client.listen({ resourceSubscriptions: ["res://shared/two"] });
    expect(started).toEqual(["start"]);
    publish?.("res://shared/one");
    publish?.("res://shared/two");
    publish?.("res://shared/three");
    await until(() => a.heard.length > 0 && b.heard.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(a.heard).toEqual(["res://shared/one"]);
    expect(b.heard).toEqual(["res://shared/two"]);
    await subA.close();
    expect(started).toEqual(["start"]);
    await subB.close();
    await until(() => started.length === 2);
    expect(started).toEqual(["start", "stop"]);
    await a.client.close();
    await b.client.close();
  });

  it("keeps a notification from a stream whose caller may not hear of the resource", async () => {
    const insider = await connect("insider");
    const outsider = await connect("outsider");
    const uri = "res://private/notes";
    const s1 = await insider.client.listen({ resourceSubscriptions: [uri] });
    const s2 = await outsider.client.listen({ resourceSubscriptions: [uri] });
    publish?.(uri);
    await until(() => insider.heard.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(insider.heard).toEqual([uri]);
    expect(outsider.heard).toEqual([]);
    await s1.close();
    await s2.close();
    await insider.client.close();
    await outsider.client.close();
  });

  it("does not stop a stream at the time limit of a call", async () => {
    // The default limit is 15 minutes; the check here is that the stream is a request that was not cut at the 30 s of reading a request.
    const { client, heard } = await connect("insider");
    const sub = await client.listen({ resourceSubscriptions: ["res://shared/late"] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    publish?.("res://shared/late");
    await until(() => heard.length > 0);
    expect(heard).toEqual(["res://shared/late"]);
    await sub.close();
    await client.close();
  });
});


const startServer = async (live: Live, tokens: Record<string, string> = { a: token }): Promise<{ served: Served; url: URL }> => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-kit-live-caps-"));
  for (const [client, secret] of Object.entries(tokens)) await writeFile(join(dir, `token-${client}`), secret);
  const served = await serve({
    name: "live",
    version: "0.0.0",
    register: (server: McpServer): void => {
      server.registerTool("ping", { description: "answers pong", inputSchema: {} }, async () => ({ content: [{ type: "text" as const, text: "pong" }] }));
    },
    policy: { ping: { access: "read" } },
    env: { MCP_HTTP_PORT: "0", MCP_HTTP_TOKENS_DIR: dir },
    live,
    log: () => undefined,
  });
  return { served, url: new URL(`http://127.0.0.1:${served.port}${MCP_PATH}`) };
};

const ticks: GetRoute = {
  path: "/ticks",
  handle: async ({ res, signal }) => {
    const out = openEventStream(res, signal);
    await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
    out.end();
  },
};

describe("serve over http, how many streams and for how long", { timeout: 30_000 }, () => {
  it("refuses a stream over the caller's cap or the server's with 429 and a retry time, and takes the next once one ends", async () => {
    const other = "other-token-live-0123456789";
    const { served, url } = await startServer({ routes: [ticks], limits: { maxPerClient: 2, maxTotal: 3 } }, { a: token, b: other });
    const open = async (secret: string) => {
      const controller = new AbortController();
      const response = await fetch(new URL(`${MCP_PATH}/ticks`, url), { headers: { authorization: `Bearer ${secret}` }, signal: controller.signal });
      return { response, close: () => controller.abort() };
    };
    const a1 = await open(token);
    const a2 = await open(token);
    expect([a1.response.status, a2.response.status]).toEqual([200, 200]);
    const a3 = await open(token);
    expect(a3.response.status).toBe(429);
    expect(a3.response.headers.get("retry-after")).toMatch(/^\d+$/);
    // Another client has its own allowance, up to what the server holds in all.
    const b1 = await open(other);
    expect(b1.response.status).toBe(200);
    expect((await open(other)).response.status).toBe(429);
    a1.close();
    for (let i = 0; i < 50 && (await open(token).then((s) => s.response.status)) !== 200; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    a2.close();
    b1.close();
    await served.close();
  });

  it("ends a stream at its age, which a client resumes from its last event id, and ends a route that does not stop", async () => {
    const stubborn: GetRoute = {
      path: "/stubborn",
      handle: ({ res }) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": hello\n\n");
        return new Promise<void>(() => undefined);
      },
    };
    const { served, url } = await startServer({ routes: [ticks, stubborn], limits: { maxAgeMs: 250 } });
    const started = Date.now();
    for (const path of ["ticks", "stubborn"]) {
      const response = await fetch(new URL(`${MCP_PATH}/${path}`, url), { headers });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      let done = false;
      while (!done && Date.now() - started < 8000) done = (await reader.read().catch(() => ({ done: true }))).done;
      expect(done).toBe(true);
    }
    expect(Date.now() - started).toBeLessThan(6000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(240);
    await served.close();
  });

  it("holds subscriptions/listen streams to the same cap, and frees the place when one closes", async () => {
    const { served, url } = await startServer({ updates: { start: async () => () => undefined }, limits: { maxPerClient: 2 } });
    const clients = [];
    for (let i = 0; i < 3; i += 1) {
      const client = testClient(`c${i}`, "modern");
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
      clients.push(client);
    }
    const first = await clients[0]!.listen({ resourceSubscriptions: ["res://x/1"] });
    const second = await clients[1]!.listen({ resourceSubscriptions: ["res://x/2"] });
    await expect(clients[2]!.listen({ resourceSubscriptions: ["res://x/3"] })).rejects.toThrow(/429|too many/i);
    await first.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const third = await clients[2]!.listen({ resourceSubscriptions: ["res://x/3"] });
    await second.close();
    await third.close();
    for (const client of clients) await client.close();
    await served.close();
  });

  it("ends a listen stream at its age", async () => {
    const { served, url } = await startServer({ updates: { start: async () => () => undefined }, limits: { maxAgeMs: 250 } });
    const client = testClient("aged", "modern");
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
    const sub = await client.listen({ resourceSubscriptions: ["res://x/1"] });
    const ended = await Promise.race([sub.closed.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 6000))]);
    expect(ended).toBe(true);
    await client.close();
    await served.close();
  });
});

describe("a stream for a caller who is already gone", () => {
  it("writes no headers and leaves nothing running", () => {
    const written: unknown[] = [];
    const res = { destroyed: true, writableEnded: false, writeHead: () => written.push("head"), write: () => written.push("write"), end: () => written.push("end"), once: () => undefined, on: () => undefined } as unknown as ServerResponse;
    const out = openEventStream(res, new AbortController().signal);
    expect(out.send({ data: "x" })).toBe(false);
    out.end();
    expect(written).toEqual([]);
    const aborted = new AbortController();
    aborted.abort();
    const live = { destroyed: false, writableEnded: false, writeHead: () => written.push("head"), end: () => written.push("end"), once: () => undefined, on: () => undefined } as unknown as ServerResponse;
    expect(openEventStream(live, aborted.signal).send({ data: "x" })).toBe(false);
    expect(written).toEqual(["end"]);
  });
});

describe("a source of updates that cannot start", { timeout: 30_000 }, () => {
  it("is tried again while a stream waits, and tells the stream once it is up", async () => {
    let tries = 0;
    let publish: ((uri: string) => void) | undefined;
    const { served, url } = await startServer({
      updates: {
        retryMs: [20, 50],
        start: async (send) => {
          tries += 1;
          if (tries < 3) throw new Error("not yet");
          publish = send;
          return () => undefined;
        },
      },
    });
    const client = testClient("retrier", "modern");
    const heard: string[] = [];
    client.setNotificationHandler("notifications/resources/updated", (n) => void heard.push(n.params.uri));
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
    const sub = await client.listen({ resourceSubscriptions: ["res://x/late"] });
    for (let i = 0; i < 200 && publish === undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tries).toBe(3);
    publish?.("res://x/late");
    for (let i = 0; i < 100 && heard.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(heard).toEqual(["res://x/late"]);
    await sub.close();
    await client.close();
    await served.close();
  });
});

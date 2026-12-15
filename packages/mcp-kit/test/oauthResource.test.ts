import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { McpServer, ProtocolEra } from "@modelcontextprotocol/server";
import { exportJWK, generateKeyPair, type JWK, SignJWT, UnsecuredJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { callerIdentity } from "../src/serve/guard.js";
import { metadataPathsFor, oauthResourceFrom, resourceMetadataOf } from "../src/serve/oauthResource.js";
import { listenFrom, MCP_PATH, serve, type Served } from "../src/serve.js";
import { testClient } from "../src/smoke.js";

/** An invented resource: the listener's Host check takes the loopback names whatever this says. */
const RESOURCE = "https://mcp.example.com/mcp";

describe("oauthResourceFrom", () => {
  const base = { MCP_HTTP_OAUTH_ISSUER: "https://auth.example.com/realms/demo", MCP_HTTP_OAUTH_RESOURCE: RESOURCE };

  it("is undefined without an issuer, and refuses the other variables alone", () => {
    expect(oauthResourceFrom({})).toBeUndefined();
    expect(() => oauthResourceFrom({ MCP_HTTP_OAUTH_RESOURCE: RESOURCE })).toThrow(/without MCP_HTTP_OAUTH_ISSUER/);
  });

  it("reads the issuer and resource, the audience defaulting to the resource", () => {
    expect(oauthResourceFrom({ ...base, MCP_HTTP_OAUTH_SCOPES: "mcp:read, mcp:write" })).toEqual({
      issuer: "https://auth.example.com/realms/demo",
      resource: RESOURCE,
      audience: RESOURCE,
      scopes: ["mcp:read", "mcp:write"],
    });
    expect(oauthResourceFrom({ ...base, MCP_HTTP_OAUTH_RESOURCE: `${RESOURCE}/`, MCP_HTTP_OAUTH_AUDIENCE: "api://rates" })).toMatchObject({ resource: RESOURCE, audience: "api://rates" });
  });

  it("refuses a resource it could not be reached by, and plain http off the machine", () => {
    expect(() => oauthResourceFrom({ MCP_HTTP_OAUTH_ISSUER: base.MCP_HTTP_OAUTH_ISSUER })).toThrow(/without MCP_HTTP_OAUTH_RESOURCE/);
    expect(() => oauthResourceFrom({ ...base, MCP_HTTP_OAUTH_RESOURCE: "http://mcp.example.com/mcp" })).toThrow(/not an https address/);
    expect(() => oauthResourceFrom({ ...base, MCP_HTTP_OAUTH_ISSUER: "http://auth.example.com" })).toThrow(/not an https address/);
    expect(() => oauthResourceFrom({ ...base, MCP_HTTP_OAUTH_RESOURCE: "https://mcp.example.com/" })).toThrow(/has no path/);
    expect(() => oauthResourceFrom({ ...base, MCP_HTTP_OAUTH_RESOURCE: `${RESOURCE}?x=1` })).toThrow(/query/);
    // The error ends in the log, so it names the variable and never repeats an address that may hold a password.
    for (const address of ["https://admin:hunter2@auth.example.com", "http://admin:hunter2@auth.example.com", "admin:hunter2@auth example"]) {
      for (const variable of ["MCP_HTTP_OAUTH_ISSUER", "MCP_HTTP_OAUTH_RESOURCE"]) {
        const said = (() => {
          try {
            oauthResourceFrom({ ...base, [variable]: address });
            return "";
          } catch (error: unknown) {
            return String(error);
          }
        })();
        expect(said).toContain(variable);
        expect(said).not.toContain("hunter2");
      }
    }
    expect(() => oauthResourceFrom({ ...base, MCP_HTTP_OAUTH_INTROSPECTION_SECRET: "s" })).toThrow(/without MCP_HTTP_OAUTH_INTROSPECTION_CLIENT_ID/);
  });

  it("publishes the metadata where RFC 9728 puts it, at the listener's own route, and bare", () => {
    const oauth = oauthResourceFrom(base)!;
    expect(metadataPathsFor(oauth, "/bnr")).toEqual(["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource/bnr", "/.well-known/oauth-protected-resource"]);
    expect(resourceMetadataOf(oauth, "Rates")).toEqual({ resource: RESOURCE, authorization_servers: [base.MCP_HTTP_OAUTH_ISSUER], bearer_methods_supported: ["header"], resource_name: "Rates" });
  });
});

describe("listenFrom, with OAuth", () => {
  const env = { MCP_HTTP_PORT: "3000", MCP_HTTP_OAUTH_ISSUER: "https://auth.example.com", MCP_HTTP_OAUTH_RESOURCE: RESOURCE };

  it("is the oauth listener", () => {
    expect(listenFrom(env)).toMatchObject({ kind: "oauth", port: 3000, path: "/mcp", oauth: { issuer: "https://auth.example.com", resource: RESOURCE } });
  });

  it("binds another address without MCP_HTTP_ALLOWED_HOSTS, the resource's host being the name clients use", () => {
    expect(listenFrom({ ...env, MCP_HTTP_HOST: "0.0.0.0" })).toMatchObject({ kind: "oauth", host: "0.0.0.0" });
  });

  it("refuses a mix with tokens, public hosts, the file endpoints, or no port", () => {
    expect(() => listenFrom({ ...env, MCP_HTTP_TOKEN_FILE: "/t" })).toThrow(/signs callers in one way/);
    expect(() => listenFrom({ ...env, MCP_HTTP_PUBLIC_HOSTS: "mcp.example.com" })).toThrow(/signs callers in one way/);
    expect(() => listenFrom({ ...env, MCP_HTTP_FILES_OUTBOX: "/srv/out" })).toThrow(/static tokens only/);
    expect(() => listenFrom({ ...env, MCP_HTTP_CLIENT_IP_HEADER: "x-forwarded-for" })).toThrow(/subject/);
    expect(() => listenFrom({ ...env, MCP_HTTP_PORT: "" })).toThrow(/without MCP_HTTP_PORT/);
  });
});

/** A fake authorization server on loopback: metadata, keys, and an introspection endpoint over a table of opaque tokens. */
type FakeIssuer = { readonly issuer: string; readonly close: () => Promise<void>; readonly sign: (claims: Record<string, unknown>, options?: { readonly expiresIn?: string | null; readonly key?: "own" | "other" }) => Promise<string>; readonly opaque: Map<string, Record<string, unknown>>; readonly introspections: () => number };

const fakeIssuer = async (options: { readonly keysDown?: boolean } = {}): Promise<FakeIssuer> => {
  const own = await generateKeyPair("ES256", { extractable: true });
  const other = await generateKeyPair("ES256", { extractable: true });
  const jwk: JWK = { ...(await exportJWK(own.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const opaque = new Map<string, Record<string, unknown>>();
  let introspected = 0;
  let issuer = "";
  const server: Server = createServer((req, res) => {
    const json = (body: unknown): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/.well-known/oauth-authorization-server") {
      return json({ issuer, jwks_uri: `${issuer}/jwks`, introspection_endpoint: `${issuer}/introspect`, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` });
    }
    if (req.url === "/jwks") {
      if (options.keysDown === true) {
        res.writeHead(503);
        res.end();
        return;
      }
      return json({ keys: [jwk] });
    }
    if (req.url === "/introspect" && req.method === "POST") {
      introspected += 1;
      if (req.headers.authorization !== `Basic ${Buffer.from("rs-client:rs-secret").toString("base64")}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => json(opaque.get(new URLSearchParams(body).get("token") ?? "") ?? { active: false }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    issuer,
    opaque,
    introspections: () => introspected,
    sign: async (claims, options = {}) => {
      const jwt = new SignJWT(claims).setProtectedHeader({ alg: "ES256", kid: "k1" }).setIssuedAt();
      if (options.expiresIn !== null) jwt.setExpirationTime(options.expiresIn ?? "5m");
      return jwt.sign(options.key === "other" ? other.privateKey : own.privateKey);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const register = (server: McpServer): void => {
  server.registerTool("whoami", { description: "says who called", inputSchema: {} }, async (_args, ctx) => {
    const sdkSees = (ctx as { readonly http?: { readonly authInfo?: { readonly clientId?: string } } }).http?.authInfo?.clientId;
    return { content: [{ type: "text" as const, text: JSON.stringify({ identity: callerIdentity() ?? null, sdkSees: sdkSees ?? null }) }] };
  });
};

const post = async (url: URL, token: string | undefined): Promise<Response> =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });

describe("serve, as an OAuth resource server", () => {
  let as: FakeIssuer;
  let served: Served;
  let url: URL;
  const audit: string[] = [];

  beforeAll(async () => {
    as = await fakeIssuer();
    served = await serve({
      name: "test",
      version: "0.0.0",
      register,
      policy: { whoami: { access: "read" } },
      env: { MCP_HTTP_PORT: "0", MCP_HTTP_OAUTH_ISSUER: as.issuer, MCP_HTTP_OAUTH_RESOURCE: RESOURCE, MCP_HTTP_OAUTH_SCOPES: "mcp" },
      log: (line) => audit.push(line),
    });
    url = new URL(`http://127.0.0.1:${served.port}${MCP_PATH}`);
  });

  afterAll(async () => {
    await served.close();
    await as.close();
  });

  const valid = (extra: Record<string, unknown> = {}): Promise<string> => as.sign({ iss: as.issuer, aud: RESOURCE, sub: "user-1", client_id: "a-connector", scope: "mcp", ...extra });

  it("answers a request without a token with 401 and the challenge that names the metadata", async () => {
    const response = await post(url, undefined);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/^Bearer /);
    expect(response.headers.get("www-authenticate")).toContain('resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"');
  });

  it("publishes the metadata, with the resource exactly as configured, to anyone", async () => {
    const response = await fetch(new URL("/.well-known/oauth-protected-resource/mcp", url));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ resource: RESOURCE, authorization_servers: [as.issuer], bearer_methods_supported: ["header"], scopes_supported: ["mcp"], resource_name: "test" });
    expect((await fetch(new URL("/.well-known/oauth-protected-resource/other", url))).status).toBe(401);
  });

  it.each([
    ["an expired token", () => as.sign({ iss: as.issuer, aud: RESOURCE, sub: "user-1", scope: "mcp" }, { expiresIn: "-5m" }), /expired/],
    ["a token for another resource", () => valid({ aud: "https://other.example.com/mcp" }), /another resource/],
    ["a token from another issuer", () => valid({ iss: "https://evil.example.com" }), /another authorization server|iss/],
    ["a token signed with another key", () => as.sign({ iss: as.issuer, aud: RESOURCE, sub: "user-1", scope: "mcp" }, { key: "other" }), /signature/],
    ["something that is not a JWT", async () => "not-a-jwt-at-all", /not a signed JWT/],
    ["an unsigned JWT", async () => new UnsecuredJWT({ iss: as.issuer, aud: RESOURCE, sub: "user-1", scope: "mcp" }).setExpirationTime("5m").encode(), /algorithm/],
    [
      "a JWT signed with a shared secret",
      () => new SignJWT({ iss: as.issuer, aud: RESOURCE, sub: "user-1", scope: "mcp" }).setProtectedHeader({ alg: "HS256" }).setExpirationTime("5m").sign(new TextEncoder().encode("a-shared-secret-of-thirty-two-bytes!")),
      /algorithm/,
    ],
    [
      "a token with no expiry",
      () => as.sign({ iss: as.issuer, aud: RESOURCE, sub: "user-1", scope: "mcp" }, { expiresIn: null }),
      /exp/,
    ],
  ])("refuses %s with 401 invalid_token", async (_name, make, reason) => {
    const response = await post(url, await make());
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect((await response.json()) as { error_description: string }).toMatchObject({ error: "invalid_token", error_description: expect.stringMatching(reason) });
  });

  it("takes an audience given as a list that holds the resource", async () => {
    expect((await post(url, await valid({ aud: ["https://other.example.com/mcp", RESOURCE] }))).status).toBe(200);
  });

  it("answers the metadata only on a Host it serves", async () => {
    const response = await new Promise<number>((resolve, reject) => {
      const req = request(new URL("/.well-known/oauth-protected-resource/mcp", url), { headers: { host: "evil.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    expect(response).toBe(421);
  });

  it("refuses a token without the required scope with 403 insufficient_scope", async () => {
    const response = await post(url, await valid({ scope: "profile" }));
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
  });

  it.each(["legacy", "modern"] as const satisfies readonly ProtocolEra[])("lets a valid token in, and the tool sees the caller's subject (protocol %s)", async (era) => {
    const token = await valid();
    const client = testClient("test-client", era);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const result = (await client.callTool({ name: "whoami", arguments: {} })) as { content: { text: string }[] };
    const seen = JSON.parse(result.content[0]!.text) as { identity: Record<string, unknown>; sdkSees: string };
    expect(seen.identity).toMatchObject({ subject: "user-1", issuer: as.issuer, clientId: "a-connector", scopes: ["mcp"] });
    expect(seen.sdkSees).toBe("a-connector");
    await client.close();
    expect(audit.some((line) => line.includes('"client":"user-1"'))).toBe(true);
  });
});

describe("serve, as an OAuth resource server that introspects", () => {
  let as: FakeIssuer;
  let served: Served;
  let url: URL;

  beforeAll(async () => {
    as = await fakeIssuer();
    served = await serve({
      name: "test",
      version: "0.0.0",
      register,
      policy: { whoami: { access: "read" } },
      env: {
        MCP_HTTP_PORT: "0",
        MCP_HTTP_OAUTH_ISSUER: as.issuer,
        MCP_HTTP_OAUTH_RESOURCE: RESOURCE,
        MCP_HTTP_OAUTH_INTROSPECTION_CLIENT_ID: "rs-client",
        MCP_HTTP_OAUTH_INTROSPECTION_SECRET: "rs-secret",
      },
      log: () => undefined,
    });
    url = new URL(`http://127.0.0.1:${served.port}${MCP_PATH}`);
    const exp = Math.floor(Date.now() / 1000) + 300;
    as.opaque.set("opaque-good", { active: true, iss: as.issuer, aud: [RESOURCE, "account"], sub: "user-2", client_id: "a-connector", exp });
    as.opaque.set("opaque-other-aud", { active: true, iss: as.issuer, aud: "https://other.example.com/mcp", sub: "user-2", exp });
    as.opaque.set("opaque-expired", { active: true, iss: as.issuer, aud: RESOURCE, sub: "user-2", exp: exp - 3600 });
  });

  afterAll(async () => {
    await served.close();
    await as.close();
  });

  it("lets an active token for this resource in, and the tool sees its subject", async () => {
    const client = testClient("test-client");
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: "Bearer opaque-good" } } }));
    const result = (await client.callTool({ name: "whoami", arguments: {} })) as { content: { text: string }[] };
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ identity: { subject: "user-2", clientId: "a-connector" } });
    await client.close();
  });

  it("asks the authorization server once for a token used twice", async () => {
    const before = as.introspections();
    expect((await post(url, "opaque-good")).status).toBe(200);
    expect((await post(url, "opaque-good")).status).toBe(200);
    expect(as.introspections()).toBeLessThanOrEqual(before + 1);
  });

  it.each([
    ["an unknown token", "opaque-unknown", /not active/],
    ["a token for another resource", "opaque-other-aud", /another resource/],
    ["an expired token", "opaque-expired", /expired/],
  ])("refuses %s", async (_name, token, reason) => {
    const before = as.introspections();
    const response = await post(url, token);
    expect(response.status).toBe(401);
    expect((await response.json()) as { error_description: string }).toMatchObject({ error_description: expect.stringMatching(reason) });
    expect(as.introspections()).toBe(before + 1);
  });
});

describe("serve, as an OAuth resource server whose issuer's keys cannot be read", () => {
  let as: FakeIssuer;
  let served: Served;
  let url: URL;

  beforeAll(async () => {
    as = await fakeIssuer({ keysDown: true });
    served = await serve({
      name: "test",
      version: "0.0.0",
      register,
      policy: { whoami: { access: "read" } },
      env: { MCP_HTTP_PORT: "0", MCP_HTTP_OAUTH_ISSUER: as.issuer, MCP_HTTP_OAUTH_RESOURCE: RESOURCE },
      log: () => undefined,
    });
    url = new URL(`http://127.0.0.1:${served.port}${MCP_PATH}`);
  });

  afterAll(async () => {
    await served.close();
    await as.close();
  });

  it("answers 500 server_error, never invalid_token, so a client keeps its token", async () => {
    const response = await post(url, await as.sign({ iss: as.issuer, aud: RESOURCE, sub: "user-1" }));
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: "server_error" });
  });
});

describe("serve, with static tokens, after the door became asynchronous", () => {
  it("answers a wrong token exactly as before", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-kit-oauth-"));
    await writeFile(join(dir, "token"), "a-token-of-sixteen-or-more\n");
    const served = await serve({ name: "test", version: "0.0.0", register, policy: { whoami: { access: "read" } }, env: { MCP_HTTP_PORT: "0", MCP_HTTP_TOKEN_FILE: join(dir, "token") }, log: () => undefined });
    try {
      const response = await post(new URL(`http://127.0.0.1:${served.port}${MCP_PATH}`), "wrong");
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBeNull();
      expect(await response.text()).toBe("unauthorized\n");
    } finally {
      await served.close();
    }
  });
});

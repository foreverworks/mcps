import { createServer } from "node:net";
import type { AddressInfo } from "node:net";

import type { Served } from "@foreverworks/mcp-kit";
import { Client, StreamableHTTPClientTransport, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startIssuer, type Issuer } from "../src/issuer.js";
import { hashPassword, parsePasswordHash, passwordMatches } from "../src/password.js";
import { issuerSettingsFrom } from "../src/settings.js";
import { startWhoami } from "../src/whoami.js";

/** An invented public address for the whoami server; the test's fetch carries it to the loopback listener. */
const RESOURCE = "https://mcp.example.com/mcp";
const CALLBACK = "http://127.0.0.1:1/callback";
const PASSWORD = "correct horse battery staple";

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

describe("password hashes", () => {
  it("match the password they were made from, and nothing else", async () => {
    const hash = parsePasswordHash(await hashPassword(PASSWORD));
    expect(await passwordMatches(PASSWORD, hash)).toBe(true);
    expect(await passwordMatches("correct horse", hash)).toBe(false);
  });

  it("refuse a hash in another shape, with how to make one", () => {
    expect(() => parsePasswordHash("hunter2")).toThrow(/oauth-testbed hash-password/);
    expect(() => parsePasswordHash("scrypt:0:8:1:c2FsdA:a2V5")).toThrow(/scrypt:<N>/);
  });
});

describe("issuerSettingsFrom", () => {
  const base = { OAUTH_TESTBED_ISSUER: "https://auth.example.com/", OAUTH_TESTBED_RESOURCES: RESOURCE, OAUTH_TESTBED_PASSWORD_SCRYPT: "" };

  it("names each missing variable", () => {
    expect(() => issuerSettingsFrom({})).toThrow(/OAUTH_TESTBED_ISSUER/);
    expect(() => issuerSettingsFrom({ OAUTH_TESTBED_ISSUER: "https://auth.example.com" })).toThrow(/OAUTH_TESTBED_RESOURCES/);
    expect(() => issuerSettingsFrom(base)).toThrow(/OAUTH_TESTBED_PASSWORD_SCRYPT/);
  });

  it("refuses plain http off this machine, and trims the issuer's trailing slash", async () => {
    const hash = await hashPassword(PASSWORD);
    expect(() => issuerSettingsFrom({ ...base, OAUTH_TESTBED_PASSWORD_SCRYPT: hash, OAUTH_TESTBED_ISSUER: "http://auth.example.com" })).toThrow(/https/);
    expect(issuerSettingsFrom({ ...base, OAUTH_TESTBED_PASSWORD_SCRYPT: hash, OAUTH_TESTBED_REDIRECT_URIS: "https://a.example/cb, https://b.example/cb" })).toMatchObject({
      issuer: "https://auth.example.com",
      user: "tester",
      port: 8080,
      redirectUris: ["https://a.example/cb", "https://b.example/cb"],
      accessTokenTtl: 600,
    });
  });
});

/** A browser for the sign-in: follows redirects by hand and keeps cookies, as a person's browser would. */
const browser = () => {
  const jar = new Map<string, string>();
  const send = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const response = await fetch(url, { ...init, redirect: "manual", headers: { ...(init.headers as Record<string, string> | undefined), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair!.indexOf("=");
      jar.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return response;
  };
  return { send };
};

/** Follows redirects from `url` until one leaves for the client's callback, or a page answers. */
const follow = async (b: ReturnType<typeof browser>, url: string): Promise<{ readonly callback?: URL; readonly page?: Response; readonly at: string }> => {
  let at = url;
  for (let hop = 0; hop < 10; hop += 1) {
    const response = await b.send(at);
    const location = response.headers.get("location");
    if (location === null) return { page: response, at };
    const next = new URL(location, at);
    if (next.href.startsWith(CALLBACK)) return { callback: next, at };
    at = next.href;
  }
  throw new Error("too many redirects");
};

describe("a sign-in with the MCP SDK's OAuth client", () => {
  let issuer: Issuer;
  let whoami: Served;
  const log: string[] = [];
  /** Carries the invented public address to the loopback listener, as a reverse proxy would. */
  const toLoopback: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin === new URL(RESOURCE).origin) return fetch(`http://127.0.0.1:${whoami.port}${url.pathname}${url.search}`, init);
    return fetch(input, init);
  };

  beforeAll(async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    issuer = await startIssuer(
      issuerSettingsFrom({ OAUTH_TESTBED_ISSUER: url, OAUTH_TESTBED_PORT: String(port), OAUTH_TESTBED_RESOURCES: RESOURCE, OAUTH_TESTBED_PASSWORD_SCRYPT: await hashPassword(PASSWORD), OAUTH_TESTBED_REDIRECT_URIS: CALLBACK }),
      (line) => log.push(line),
    );
    whoami = await startWhoami("0.0.0", { MCP_HTTP_PORT: "0", MCP_HTTP_OAUTH_ISSUER: url, MCP_HTTP_OAUTH_RESOURCE: RESOURCE }, () => undefined);
  });

  afterAll(async () => {
    await whoami?.close();
    await issuer?.close();
  });

  it("publishes discovery at the RFC 8414 address too, with registration, S256 and resource indicators", async () => {
    const meta = (await (await fetch(`${issuer.url}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(meta.issuer).toBe(issuer.url);
    expect(meta.registration_endpoint).toBe(`${issuer.url}/reg`);
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    expect(meta.authorization_response_iss_parameter_supported).toBe(true);
  });

  it("finds the issuer from the 401, registers, signs in and calls whoami as the user", async () => {
    let authorizationUrl: URL | undefined;
    let verifier = "";
    let info: Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>;
    let tokens: Awaited<ReturnType<OAuthClientProvider["tokens"]>>;
    const provider: OAuthClientProvider = {
      redirectUrl: CALLBACK,
      clientMetadata: { client_name: "testbed test", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
      clientInformation: () => info,
      saveClientInformation: (value) => {
        info = value;
      },
      tokens: () => tokens,
      saveTokens: (value) => {
        tokens = value;
      },
      redirectToAuthorization: (url) => {
        authorizationUrl = url;
      },
      saveCodeVerifier: (value) => {
        verifier = value;
      },
      codeVerifier: () => verifier,
    };

    const first = new StreamableHTTPClientTransport(new URL(RESOURCE), { authProvider: provider, fetch: toLoopback });
    await expect(new Client({ name: "t", version: "0" }).connect(first)).rejects.toThrow(/nauthorized/);
    expect(authorizationUrl?.searchParams.get("resource")).toBe(RESOURCE);
    expect(authorizationUrl?.searchParams.get("code_challenge_method")).toBe("S256");

    const b = browser();
    const login = await follow(b, authorizationUrl!.href);
    expect(await login.page?.text()).toContain("testbed test");
    // A browser applies form-action to the redirects after the form too, and they end at the client's origin.
    expect(login.page?.headers.get("content-security-policy")).not.toContain("form-action");
    const form = (password: string) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ username: "tester", password }).toString() });
    const action = `${login.at}/login`;

    expect((await b.send(action, form("wrong"))).status).toBe(401);
    const signedIn = await b.send(action, form(PASSWORD));
    const done = await follow(b, new URL(signedIn.headers.get("location")!, action).href);
    const code = done.callback?.searchParams.get("code");
    expect(code, `${done.callback?.href} ${log.join(" | ")}`).toBeTruthy();

    await first.finishAuth(done.callback!.searchParams);
    expect(tokens?.refresh_token).toBeTruthy();
    const claims = decodeJwt(tokens!.access_token);
    expect(claims).toMatchObject({ iss: issuer.url, aud: RESOURCE, sub: "tester", client_id: info?.client_id });

    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { authProvider: provider, fetch: toLoopback }));
    const result = await client.callTool({ name: "whoami", arguments: {} });
    expect(result.structuredContent).toMatchObject({ identity: { subject: "tester", issuer: issuer.url, clientId: info?.client_id } });
    await client.close();
    expect(log.some((line) => line.startsWith("the test user signed in"))).toBe(true);
  });

  const register = async (redirect: string): Promise<string> => {
    const response = await fetch(`${issuer.url}/reg`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: "none" }) });
    expect(response.status).toBe(201);
    return ((await response.json()) as { client_id: string }).client_id;
  };
  const authorize = (clientId: string, redirect: string, resource: string): Promise<Response> =>
    fetch(`${issuer.url}/auth?${new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: redirect, resource, code_challenge: "x".repeat(43), code_challenge_method: "S256" })}`, { redirect: "manual" });

  it("refuses to sign in for a resource it does not serve", async () => {
    const response = await authorize(await register(CALLBACK), CALLBACK, "https://other.example.com/mcp");
    expect(new URL(response.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
  });

  it("refuses a redirect address outside OAUTH_TESTBED_REDIRECT_URIS, without redirecting there", async () => {
    const elsewhere = "https://elsewhere.example.com/callback";
    const response = await authorize(await register(elsewhere), elsewhere, RESOURCE);
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });
});

describe("the issuer's settings", () => {
  it("refuses an address with a password in it, and does not repeat it: the error goes to the log", () => {
    for (const address of ["https://admin:hunter2@auth.example.com", "http://admin:hunter2@auth.example.com", "admin:hunter2@auth example"]) {
      const read = () => issuerSettingsFrom({ OAUTH_TESTBED_ISSUER: address, OAUTH_TESTBED_RESOURCES: RESOURCE, OAUTH_TESTBED_PASSWORD_SCRYPT: "unread" });
      expect(read).toThrow(/^(?!.*hunter2)/);
    }
  });
});

/**
 * The server as a client sees it, through the kit's guard, against an in-process
 * stand-in for Atlassian: its MCP server behind a bearer check, and the sign-in service
 * it points at (discovery from the 401, dynamic registration, PKCE, rotating
 * refresh tokens). No network beyond loopback, no real account.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";
import { afterEach, describe, expect, it } from "vitest";

import { buildDeps } from "../src/composition.js";
import { type Access, missingScopes, scopesFor } from "../src/domain/access.js";
import { CLASSIFIED_TOOLS, READ_TOOLS, toolsFor, WITHHELD_TOOLS, WRITE_TOOLS } from "../src/domain/tools.js";
import { policyFor } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { type Fake, startFake } from "./fakeAtlassian.js";

/** What the fake lists: every classified tool and one nobody has classified. */
const LISTED = CLASSIFIED_TOOLS.length + 1;
const OWN = ["begin_authorization", "complete_authorization", "health", "refresh_grant"];
const REDIRECT = "http://localhost:8978/callback";
const WRITE_SCOPES = ["write:jira:agent-interface", "write:confluence:agent-interface"];

const open: Fake[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((f) => f.close()));
});

const setup = async (access: Access = "read") => {
  const fake = await startFake();
  open.push(fake);
  const stateDir = await mkdtemp(join(tmpdir(), "atlassian-state-"));
  const clock = { t: 1_800_000_000 };
  const deps = await buildDeps({}, { config: { upstreamUrl: fake.mcpUrl, access }, stateDir, now: () => clock.t });
  const serverFor = (d: typeof deps) => {
    const server = new McpServer({ name: "atlassian", version: "test" });
    registerAll(guard(server, { service: "atlassian", policy: policyFor(d.config.access), log: () => undefined }), d);
    return server;
  };
  /** A client of a fresh server, as the HTTP transport builds one per request. */
  const connect = async () => connectInMemory(serverFor(deps));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const client = await connect();
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { ...JSON.parse(result.content[0]?.text ?? "{}"), __isError: result.isError === true, __raw: result.content[0]?.text ?? "" };
  };
  /** Begin, play the browser, complete. */
  const signIn = async () => {
    const begun = await call("begin_authorization");
    const url = new URL(begun.authorize_url);
    const code = `code-${String(fake.codes.size + 1)}-${url.searchParams.get("state")}`;
    fake.codes.set(code, url.searchParams.get("code_challenge") ?? "");
    const landed = `${begun.redirect_uri}?code=${code}&state=${url.searchParams.get("state")}`;
    return { begun, code, landed, done: () => call("complete_authorization", { redirect_url: landed }) };
  };
  return { fake, stateDir, clock, deps, serverFor, connect, call, signIn };
};

const toolNames = async (s: Awaited<ReturnType<typeof setup>>): Promise<string[]> => (await (await s.connect()).listTools()).tools.map((t) => t.name).sort();

describe("the access", () => {
  it("read mode offers only the tools that read, and asks for no write scope", async () => {
    const s = await setup("read");
    expect(await toolNames(s)).toEqual([...OWN, ...READ_TOOLS].sort());
    const begun = await s.call("begin_authorization");
    expect(begun).toMatchObject({ ok: true, access: "read", redirect_uri: REDIRECT });
    const asked = String(begun.scope).split(" ");
    expect(asked).toEqual(scopesFor("read"));
    expect(asked).toEqual(expect.arrayContaining(["offline_access", "read:jira:agent-interface", "search:confluence:agent-interface", "search:rovo:agent-interface"]));
    expect(asked.filter((scope) => /^(write|delete|manage)/.test(scope))).toEqual([]);
    expect(new URL(begun.authorize_url).searchParams.get("scope")).toBe(begun.scope);
    expect(String((s.fake.registrations[0] as { scope: string }).scope)).toBe(begun.scope);
  });

  it("write mode also offers the tools that write, and asks for the write scopes", async () => {
    const s = await setup("write");
    expect(await toolNames(s)).toEqual([...OWN, ...READ_TOOLS, ...WRITE_TOOLS].sort());
    const begun = await s.call("begin_authorization");
    expect(begun).toMatchObject({ ok: true, access: "write" });
    expect(String(begun.scope).split(" ")).toEqual(expect.arrayContaining(WRITE_SCOPES));
    expect(String(begun.scope).split(" ").filter((scope) => /^(delete|manage)/.test(scope))).toEqual([]);
  });

  it("never offers executeDestructive or a tool nobody has classified, in either access, and names them in health", async () => {
    for (const access of ["read", "write"] as const) {
      const s = await setup(access);
      await (await s.signIn()).done();
      const names = await toolNames(s);
      expect(names).not.toContain("executeDestructive");
      expect(names).not.toContain("brandNewTool");
      const h = await s.call("health");
      expect(h.tools).toMatchObject({ withheld: ["executeDestructive"], hidden: ["brandNewTool"], missing: [] });
      const client = await s.connect();
      for (const name of ["executeDestructive", "brandNewTool"]) {
        const refused = await client.callTool({ name, arguments: {} }).catch((e: unknown) => e);
        expect(String(refused)).toMatch(/not found/i);
      }
      expect(s.fake.calls).toEqual([]);
    }
  });

  it("refuses a write tool in read mode, names it in health, and forwards it in write mode as a write", async () => {
    const reading = await setup("read");
    await (await reading.signIn()).done();
    const refused = await (await reading.connect()).callTool({ name: "createJiraIssue", arguments: {} }).catch((e: unknown) => e);
    expect(String(refused)).toMatch(/not found/i);
    expect((await reading.call("health")).tools).toMatchObject({ exposed: [...READ_TOOLS].sort(), needs_write_access: [...WRITE_TOOLS].sort() });
    expect(reading.fake.calls).toEqual([]);

    const writing = await setup("write");
    await (await writing.signIn()).done();
    const created = (await (await writing.connect()).callTool({ name: "createJiraIssue", arguments: {} })) as { content: { text: string }[] };
    expect(created.content[0]?.text).toBe("createJiraIssue ran");
    expect(writing.fake.calls).toEqual([{ name: "createJiraIssue", args: {} }]);
    expect((await writing.call("health")).tools).toMatchObject({ exposed: [...READ_TOOLS, ...WRITE_TOOLS].sort(), needs_write_access: [] });
  });

  it("classifies every tool Atlassian documents, with the writes as writes and the reads as reads in the policy", () => {
    expect(READ_TOOLS).toEqual(["getAccessibleAtlassianResources", "atlassianUserInfo", "getConfluenceContent", "searchConfluence", "getJiraIssue", "listJiraIssueComments", "searchJiraIssuesUsingJql", "discover", "executeRead", "search"]);
    expect(WRITE_TOOLS).toEqual(["createConfluenceContent", "updateConfluenceContent", "createJiraIssue", "editJiraIssue", "transitionJiraIssue", "addOrEditJiraIssueComment", "executeWrite"]);
    expect(WITHHELD_TOOLS).toEqual(["executeDestructive"]);
    for (const name of READ_TOOLS) expect(policyFor("write")[name]).toEqual({ access: "read" });
    for (const name of WRITE_TOOLS) expect(policyFor("write")[name]).toEqual({ access: "write" });
    for (const name of [...WRITE_TOOLS, ...WITHHELD_TOOLS]) expect(policyFor("read")[name]).toBeUndefined();
    expect(policyFor("write")["executeDestructive"]).toBeUndefined();
    expect(toolsFor("read")).toEqual(READ_TOOLS);
  });

  it("refuses to start on a value that is neither read nor write, and reads empty as the default", async () => {
    const { configFrom } = await import("../src/infra/config.js");
    expect(() => configFrom({ ATLASSIAN_ACCESS: "admin" })).toThrow('ATLASSIAN_ACCESS "admin" is not read or write');
    await expect(buildDeps({ ATLASSIAN_ACCESS: "everything", ATLASSIAN_STATE_DIR: await mkdtemp(join(tmpdir(), "atlassian-state-")) })).rejects.toThrow("ATLASSIAN_ACCESS");
    expect(configFrom({}).access).toBe("read");
    expect(configFrom({ ATLASSIAN_ACCESS: "" }).access).toBe("read");
    expect(configFrom({ ATLASSIAN_ACCESS: " Write " }).access).toBe("write");
  });

  it("finds which scopes a grant lacks, and says nothing when the grant does not say what it holds", () => {
    const readOnly = scopesFor("read").join(" ");
    expect(missingScopes("read", readOnly)).toEqual([]);
    expect(missingScopes("write", readOnly)).toEqual(WRITE_SCOPES);
    expect(missingScopes("write", `${readOnly},${WRITE_SCOPES.join(",")}`)).toEqual([]);
    expect(missingScopes("write", undefined)).toEqual([]);
  });
});

describe("begin_authorization", () => {
  it("finds the sign-in service from the 401, registers a public client, and returns a PKCE S256 link asking for a refresh token", async () => {
    const s = await setup();
    const begun = await s.call("begin_authorization");
    const scope = scopesFor("read").join(" ");
    expect(begun).toMatchObject({ ok: true, redirect_uri: REDIRECT, scope });
    expect(s.fake.registrations).toEqual([
      {
        client_name: "MCP bridge for Atlassian",
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope,
      },
    ]);
    const url = new URL(begun.authorize_url);
    expect(url.origin + url.pathname).toBe(`${s.fake.origin}/auth/v1/oauth/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ response_type: "code", client_id: "client-1", redirect_uri: REDIRECT, scope, code_challenge_method: "S256", resource: s.fake.mcpUrl });
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("state")).toBeTruthy();
    const pending = JSON.parse(await readFile(join(s.stateDir, "pending.json"), "utf8"));
    expect(createHash("sha256").update(pending.verifier).digest("base64url")).toBe(url.searchParams.get("code_challenge"));
    expect((await stat(join(s.stateDir, "pending.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(s.stateDir, "candidate.json"))).mode & 0o777).toBe(0o600);
  });

  it("reuses the registered client, with a new state each time", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    const first = await s.call("begin_authorization");
    const second = await s.call("begin_authorization");
    expect(s.fake.registrations).toHaveLength(1);
    expect(new URL(first.authorize_url).searchParams.get("state")).not.toBe(new URL(second.authorize_url).searchParams.get("state"));
  });

  it("registers again when the access changes, since the scopes asked for are another", async () => {
    const s = await setup("read");
    await (await s.signIn()).done();
    const writing = await buildDeps({}, { config: { upstreamUrl: s.fake.mcpUrl, access: "write" }, stateDir: s.stateDir, now: () => s.clock.t });
    const client = await connectInMemory(s.serverFor(writing));
    await client.callTool({ name: "begin_authorization", arguments: {} });
    expect(s.fake.registrations).toHaveLength(2);
    expect(String((s.fake.registrations[1] as { scope: string }).scope)).toContain("write:jira:agent-interface");
  });
});

describe("complete_authorization", () => {
  it("checks the state before spending the code, then stores the grant and tells only when it ends", async () => {
    const s = await setup();
    const flow = await s.signIn();
    const wrong = await s.call("complete_authorization", { redirect_url: flow.landed.replace(/state=[^&]+/, "state=somebody-elses") });
    expect(wrong.error).toMatchObject({ kind: "authorization", message: expect.stringContaining("another sign-in") });
    expect(s.fake.tokenRequests).toHaveLength(0);

    const done = await flow.done();
    expect(done).toMatchObject({ ok: true, access_expires_at: "2027-01-15T09:00:00.000Z", refreshable: true, upstream_tools: LISTED });
    expect(done.__raw).not.toContain("access-1");
    expect(done.__raw).not.toContain("refresh-1");
    const grant = JSON.parse(await readFile(join(s.stateDir, "grant.json"), "utf8"));
    expect(grant).toMatchObject({ access_token: "access-1", refresh_token: "refresh-1", expires_at_epoch: 1_800_003_600 });
    expect((await stat(join(s.stateDir, "grant.json"))).mode & 0o777).toBe(0o600);
    expect(s.fake.tokenRequests[0]?.get("grant_type")).toBe("authorization_code");
    expect(s.fake.tokenRequests[0]?.get("client_id")).toBe("client-1");

    // The sign-in is spent: the same address cannot be used twice.
    expect((await flow.done()).error).toMatchObject({ kind: "authorization", message: expect.stringContaining("no sign-in is open") });
  });

  it("refuses an address that is not on the redirect address, or that names another issuer, before spending the code", async () => {
    const s = await setup();
    const flow = await s.signIn();
    const elsewhere = flow.landed.replace("localhost:8978/callback", "localhost:9/callback");
    expect((await s.call("complete_authorization", { redirect_url: elsewhere })).error).toMatchObject({ kind: "authorization", message: expect.stringContaining("redirect address") });
    const issuer = `${s.fake.origin}/auth/v1`;
    expect((await s.call("complete_authorization", { redirect_url: `${flow.landed}&iss=${encodeURIComponent("https://other.example.com")}` })).error).toMatchObject({ kind: "authorization", message: expect.stringContaining("iss") });
    expect(s.fake.tokenRequests).toHaveLength(0);
    // The issuer the sign-in began with is accepted when named (RFC 9207).
    expect(await s.call("complete_authorization", { redirect_url: `${flow.landed}&iss=${encodeURIComponent(issuer)}` })).toMatchObject({ ok: true });
  });

  it("answers a refusal at Atlassian's page, a stale sign-in and a bare code with what to do next", async () => {
    const s = await setup();
    const flow = await s.signIn();
    expect((await s.call("complete_authorization", { redirect_url: `${flow.begun.redirect_uri}?error=access_denied&error_description=nope` })).error).toMatchObject({ kind: "authorization", message: expect.stringContaining("access_denied") });
    expect((await s.call("complete_authorization", { redirect_url: "not an address" })).error).toMatchObject({ kind: "input" });
    s.clock.t += 601;
    expect((await flow.done()).error).toMatchObject({ kind: "authorization", message: expect.stringContaining("ten minutes") });
    // A bare code is not taken: the state is always checked.
    const again = await s.signIn();
    expect((await (await s.connect()).callTool({ name: "complete_authorization", arguments: { code: again.code } })).isError).toBe(true);
    expect(await again.done()).toMatchObject({ ok: true });
  });

  it("refuses a grant that came without a refresh token, which would end within hours", async () => {
    const s = await setup();
    s.fake.behaviour.omitRefreshToken = true;
    const flow = await s.signIn();
    const done = await flow.done();
    expect(done.error).toMatchObject({ kind: "authorization", message: expect.stringContaining("no refresh token") });
    expect(await s.call("health")).toMatchObject({ ok: false, grant: { present: false } });
  });

  it("keeps a working grant when a later sign-in comes back without a refresh token", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    s.fake.behaviour.omitRefreshToken = true;
    expect((await (await s.signIn()).done()).error).toMatchObject({ kind: "authorization" });
    expect(JSON.parse(await readFile(join(s.stateDir, "grant.json"), "utf8")).refresh_token).toBe("refresh-1");
  });

  it("leaves the working client alone until the new sign-in completes", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    const before = await readFile(join(s.stateDir, "client.json"), "utf8");
    const other = await buildDeps({}, { config: { upstreamUrl: s.fake.mcpUrl, redirectUri: "http://localhost:9999/cb" }, stateDir: s.stateDir, now: () => s.clock.t });
    const client = await connectInMemory(s.serverFor(other));
    await client.callTool({ name: "begin_authorization", arguments: {} });
    expect(s.fake.registrations).toHaveLength(2);
    expect(await readFile(join(s.stateDir, "client.json"), "utf8")).toBe(before);
    expect(JSON.parse(await readFile(join(s.stateDir, "candidate.json"), "utf8")).client_id).toBe("client-2");
    // The old grant still refreshes with the old client.
    s.clock.t += 3_600;
    expect(await s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: "EX-1" })).toMatchObject({ key: "EX-1" });
    expect(s.fake.tokenRequests.at(-1)?.get("client_id")).toBe("client-1");
  });
});

describe("Atlassian's tools", () => {
  it("forwards a call with the access token and returns Atlassian's answer as it is", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    const answer = await s.call("getJiraIssue", { cloudId: "site-1", issueIdOrKey: "EX-12" });
    expect(answer).toMatchObject({ key: "EX-12", site: "site-1" });
    expect(s.fake.calls).toEqual([{ name: "getJiraIssue", args: { cloudId: "site-1", issueIdOrKey: "EX-12", fields: [] } }]);
    expect(s.fake.callTokens).toEqual(["access-1"]);
  });

  it("lists each tool with the description and input schema Atlassian published, once it has listed them", async () => {
    const s = await setup();
    const before = (await (await s.connect()).listTools()).tools.find((t) => t.name === "getConfluenceContent");
    expect(before?.description).toContain("detail");
    expect(before?.description).toContain("forwarded as it is");
    await (await s.signIn()).done();
    const after = (await (await s.connect()).listTools()).tools.find((t) => t.name === "getJiraIssue");
    expect(after?.description).toBe("Read one Jira issue.");
    expect(after?.inputSchema).toMatchObject({ type: "object", properties: { cloudId: { type: "string", description: "The site" }, issueIdOrKey: { type: "string" } }, required: ["cloudId", "issueIdOrKey"] });
    // The list survives a restart: it is read from the state directory.
    const restarted = await buildDeps({}, { config: { upstreamUrl: s.fake.mcpUrl }, stateDir: s.stateDir });
    expect(restarted.knownTools()).toHaveLength(LISTED);
  });

  it("cuts a runaway description from the cached tool list", async () => {
    const s = await setup();
    await s.deps.rememberTools([{ name: "getJiraIssue", description: "x".repeat(10_000), inputSchema: { type: "object", properties: {} } }]);
    const tool = (await (await s.connect()).listTools()).tools.find((t) => t.name === "getJiraIssue");
    expect(tool?.description?.length).toBe(4000);
  });

  it("says to sign in when there is no grant", async () => {
    const s = await setup();
    const answer = await s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: "EX-1" });
    expect(answer.error).toMatchObject({ kind: "not_authorized", remedy: expect.stringContaining("begin_authorization") });
    expect(s.fake.calls).toEqual([]);
  });
});

describe("where a credential goes", () => {
  it("sends the resource on the authorize link, the code exchange and every refresh", async () => {
    const s = await setup();
    const flow = await s.signIn();
    expect(new URL(flow.begun.authorize_url).searchParams.get("resource")).toBe(s.fake.mcpUrl);
    await flow.done();
    s.clock.t += 3_600;
    await s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: "EX-1" });
    const grants = s.fake.tokenRequests.map((r) => [r.get("grant_type"), r.get("resource")]);
    expect(grants).toEqual([
      ["authorization_code", s.fake.mcpUrl],
      ["refresh_token", s.fake.mcpUrl],
    ]);
  });

  it("refuses sign-in documents that name a token endpoint on another origin, and registers nothing", async () => {
    const s = await setup();
    s.fake.behaviour.tokenHost = "localhost";
    const begun = await s.call("begin_authorization");
    expect(begun.error).toMatchObject({ kind: "discovery", message: expect.stringContaining("may sign in at") });
    expect(s.fake.registrations).toHaveLength(0);
  });

  it("does not follow a redirect from the token endpoint, so a code is never replayed elsewhere", async () => {
    const s = await setup();
    const flow = await s.signIn();
    s.fake.behaviour.redirectToken = true;
    const done = await flow.done();
    expect(done.error).toBeDefined();
    expect(JSON.stringify(done)).not.toContain(flow.code);
    expect(s.fake.tokenRequests).toHaveLength(0);
    await expect(readFile(join(s.stateDir, "grant.json"), "utf8")).rejects.toThrow();
  });

  it("allows exactly Atlassian's two origins, https only, and the MCP server's own address when it is another", async () => {
    const { originAllowed } = await import("../src/domain/origins.js");
    const mcp = "https://mcp.atlassian.com/v2/mcp";
    expect(originAllowed(mcp, "https://auth.atlassian.com/oauth/token")).toBe(true);
    expect(originAllowed(mcp, "https://auth.atlassian.com/VCeDsk8ZHncYF1g234fKtc4lNipbBhu3/dcr/register")).toBe(true);
    expect(originAllowed(mcp, "https://mcp.atlassian.com/oauth/token")).toBe(true);
    expect(originAllowed(mcp, "https://evil.atlassian.com/oauth/token")).toBe(false);
    expect(originAllowed(mcp, "https://auth.atlassian.com.example.net/oauth/token")).toBe(false);
    expect(originAllowed(mcp, "https://auth.atlassian.com:8443/oauth/token")).toBe(false);
    expect(originAllowed(mcp, "http://auth.atlassian.com/oauth/token")).toBe(false);
    expect(originAllowed(mcp, "http://127.0.0.1:2/token")).toBe(false);
    expect(originAllowed("http://127.0.0.1:1/v2/mcp", "http://127.0.0.1:1/token")).toBe(true);
    expect(originAllowed("http://127.0.0.1:1/v2/mcp", "http://127.0.0.1:2/token")).toBe(false);
    expect(originAllowed("http://127.0.0.1:1/v2/mcp", "http://localhost:1/token")).toBe(false);
  });
});

describe("refresh", () => {
  it("refreshes a token near expiry, rotates the refresh token and has the new pair on disk before the new token is used", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    s.clock.t += 3_600 - 30;
    const onDisk: string[] = [];
    s.fake.behaviour.onMcp = async (token) => {
      if (token === "access-2") onDisk.push(JSON.parse(await readFile(join(s.stateDir, "grant.json"), "utf8")).refresh_token);
    };
    expect(await s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: "EX-2" })).toMatchObject({ key: "EX-2" });
    expect(onDisk[0]).toBe("refresh-2");
    expect(s.fake.tokenRequests.map((r) => [r.get("grant_type"), r.get("refresh_token")])).toEqual([
      ["authorization_code", null],
      ["refresh_token", "refresh-1"],
    ]);
    expect(s.fake.callTokens).toEqual(["access-2"]);
    const stored = JSON.parse(await readFile(join(s.stateDir, "grant.json"), "utf8"));
    expect(stored).toMatchObject({ access_token: "access-2", refresh_token: "refresh-2" });
    // The old refresh token is spent: a second use of it would be refused.
    expect(s.fake.validRefresh.has("refresh-1")).toBe(false);
  });

  it("shares one refresh between concurrent calls, so a refresh token is never spent twice", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    s.clock.t += 3_600;
    s.fake.behaviour.refreshDelayMs = 50;
    const answers = await Promise.all([1, 2, 3, 4, 5].map((n) => s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: `EX-${String(n)}` })));
    expect(answers.every((a) => a.key !== undefined)).toBe(true);
    expect(s.fake.tokenRequests.filter((r) => r.get("grant_type") === "refresh_token")).toHaveLength(1);
    expect(new Set(s.fake.callTokens)).toEqual(new Set(["access-2"]));
  });

  it("refreshes once and retries when Atlassian refuses a token that still looks good", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    s.fake.validAccess.delete("access-1");
    expect(await s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: "EX-3" })).toMatchObject({ key: "EX-3" });
    expect(s.fake.callTokens).toEqual(["access-2"]);
  });

  it("keeps the grant, and sends the refresh once, when the token endpoint is busy or limits requests", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    s.clock.t += 3_600;
    for (const status of [503, 429]) {
      s.fake.behaviour.refreshStatus = status;
      const before = s.fake.tokenRequests.length;
      const answer = await s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: "EX-4" });
      expect(answer.error).toMatchObject({ kind: expect.stringMatching(/^(unreachable|upstream)$/), message: expect.stringContaining("grant is kept") });
      expect(s.fake.tokenRequests.length - before).toBe(1);
      expect(JSON.parse(await readFile(join(s.stateDir, "grant.json"), "utf8")).refresh_token).toBe("refresh-1");
    }
    s.fake.behaviour.refreshStatus = undefined;
    expect(await s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: "EX-4" })).toMatchObject({ key: "EX-4" });
  });

  it("answers not_authorized with the way back when the grant is revoked, and forgets the dead grant", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    s.clock.t += 3_600;
    s.fake.behaviour.refuseRefresh = true;
    const first = await s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: "EX-5" });
    expect(first.error).toMatchObject({ kind: "not_authorized", message: expect.stringContaining("invalid_grant"), remedy: expect.stringContaining("begin_authorization") });
    expect(first.__raw).not.toContain("refresh-1");
    const second = await s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: "EX-5" });
    expect(second.error).toMatchObject({ kind: "not_authorized", message: expect.stringContaining("no Atlassian account") });
    expect(s.fake.tokenRequests.filter((r) => r.get("grant_type") === "refresh_token")).toHaveLength(1);
    await expect(readFile(join(s.stateDir, "grant.json"), "utf8")).rejects.toThrow();
    // Signing in again brings it back.
    s.fake.behaviour.refuseRefresh = false;
    await (await s.signIn()).done();
    expect(await s.call("getJiraIssue", { cloudId: "c", issueIdOrKey: "EX-5" })).toMatchObject({ key: "EX-5" });
  });
});

describe("health and refresh_grant", () => {
  it("says what is missing when there is no grant", async () => {
    const s = await setup();
    expect(await s.call("health")).toMatchObject({ ok: false, access: "read", grant: { present: false }, client_registered: false, next: expect.stringContaining("begin_authorization") });
  });

  it("reports the mode, the grant and Atlassian's tools without ever refreshing or printing a token", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    const h = await s.call("health");
    expect(h).toMatchObject({ ok: true, access: "read", grant: { present: true, access_expires_in_seconds: 3600 }, upstream_reachable: true, upstream_tool_count: LISTED });
    expect(h.grant.scope_missing).toBeUndefined();
    s.clock.t += 3_600;
    const due = await s.call("health");
    expect(due).toMatchObject({ ok: true, next: expect.stringContaining("refresh_grant") });
    expect(s.fake.tokenRequests.filter((r) => r.get("grant_type") === "refresh_token")).toHaveLength(0);
    for (const secret of ["access-1", "refresh-1"]) expect(h.__raw + due.__raw).not.toContain(secret);
  });

  it("shows a missing write scope in write mode, with the way to fix it, and does not in read mode", async () => {
    const s = await setup("write");
    s.fake.behaviour.grantedScope = scopesFor("read").join(" ");
    await (await s.signIn()).done();
    const h = await s.call("health");
    expect(h).toMatchObject({ ok: false, access: "write", grant: { present: true, scope_missing: WRITE_SCOPES }, next: expect.stringContaining("begin_authorization") });
    expect(h.next).toContain("write:jira:agent-interface");
    s.clock.t += 3_600;
    expect(await s.call("health")).toMatchObject({ ok: false, grant: { scope_missing: WRITE_SCOPES } });

    const reading = await buildDeps({}, { config: { upstreamUrl: s.fake.mcpUrl, access: "read" }, stateDir: s.stateDir, now: () => s.clock.t });
    s.clock.t -= 3_600;
    const client = await connectInMemory(s.serverFor(reading));
    const text = ((await client.callTool({ name: "health", arguments: {} })) as { content: { text: string }[] }).content[0]?.text ?? "{}";
    expect(JSON.parse(text)).toMatchObject({ access: "read", grant: { present: true } });
    expect(JSON.parse(text).grant.scope_missing).toBeUndefined();
  });

  it("refresh_grant proves the refresh works, and says when the grant is gone", async () => {
    const s = await setup();
    await (await s.signIn()).done();
    expect(await s.call("refresh_grant")).toMatchObject({ ok: true, refreshed: true });
    s.fake.behaviour.refuseRefresh = true;
    expect((await s.call("refresh_grant")).error).toMatchObject({ kind: "not_authorized", remedy: expect.stringContaining("begin_authorization") });
  });

  it("refuses an unsafe redirect address at startup, and defaults to a localhost loopback", async () => {
    const { configFrom, DEFAULT_REDIRECT } = await import("../src/infra/config.js");
    expect(DEFAULT_REDIRECT).toBe(REDIRECT);
    expect(() => configFrom({ ATLASSIAN_REDIRECT_URI: "http://evil.example.com/cb" })).toThrow("ATLASSIAN_REDIRECT_URI");
    expect(configFrom({ ATLASSIAN_REDIRECT_URI: "https://app.example.com/cb" }).redirectUri).toBe("https://app.example.com/cb");
  });
});

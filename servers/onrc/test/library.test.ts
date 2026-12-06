/**
 * The library entry point (src/library.ts): the same reads and the same login
 * as the server, with the session passed in per call, against a fake Keycloak
 * and a fake portal behind a stubbed fetch. Every account here is invented.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { asAppError, describeSession, isRefreshExpired, makeOnrcClient, makeOnrcLogin, type Session } from "../src/library.js";
import { type Call, challengeOf, DOCUMENTS, errorOf, fakeNetwork, ISSUER, json, jwt, PORTAL, REQUEST_ID, REQUESTS_PAGE, type Routes, SUMMARY, TOKEN_URL, tokenAnswer } from "./helpers.js";

const NOW = 1_800_000_000;
const API = `${PORTAL}/api/v1/portal-core/interf`;
const REDIRECT = `${PORTAL}/static-pages/silent-check-sso.html`;

/** A session for an invented account; `tag` shows in its access token, so a bearer header says whose it was. */
const sessionOf = (tag: string, overrides: Partial<Session> = {}): Session => ({
  accessToken: jwt({ preferred_username: tag, exp: NOW + 300 }),
  refreshToken: `refresh-of-${tag}`,
  tokenType: "Bearer",
  scope: "openid",
  obtainedAtEpoch: NOW - 10,
  accessExpEpoch: NOW + 300,
  refreshExpEpoch: NOW + 1800,
  ...overrides,
});

const bearerOf = (session: Session): string => `Bearer ${session.accessToken}`;

const portalRoutes: Routes = {
  [`GET ${API}/requests/v2`]: () => REQUESTS_PAGE,
  [`GET ${API}/requests/${REQUEST_ID}/summary`]: () => SUMMARY,
  [`GET ${API}/opis-documents/complete/${REQUEST_ID}`]: () => DOCUMENTS,
  [`GET ${API}/calculation-notes/request-details/filter`]: () => ({ metadata: { page: 0, size: 20, pages: 0, total: 0 }, data: [] }),
  [`GET ${API}/invoices`]: () => ({ invoices: { metadata: { page: 0, size: 20, pages: 1, total: 1 }, data: [{ id: "i1", invoiceNumber: 7, date: "2027-01-10", status: "PAID", total: 50, paidValue: 50 }] } }),
};

/** A Keycloak that refreshes whatever refresh token it is given, answering tokens numbered by its own counter. */
const keycloak = () => {
  const state = { refreshed: [] as Call[], counter: 0 };
  const routes: Routes = {
    [`POST ${TOKEN_URL}`]: (call) => {
      if (call.form?.["grant_type"] === "authorization_code") return call.form["code"] === "code-ok" ? tokenAnswer(++state.counter) : json({ error: "invalid_grant", error_description: "Code not valid" }, 400);
      state.refreshed.push(call);
      return tokenAnswer(++state.counter);
    },
  };
  return { state, routes };
};

describe("the onrc library: reads with the session passed in", () => {
  it("lists with the session it was given, and asks Keycloak for nothing while the access token is good", async () => {
    const calls = fakeNetwork(portalRoutes);
    const session = sessionOf("ana");
    const changes: Session[] = [];
    const client = makeOnrcClient({ session, now: () => NOW, onSession: (next) => void changes.push(next) });

    const requests = await client.listRequests();
    expect(requests).toMatchObject({ ok: true, count: 1, items: [{ id: REQUEST_ID, company: "EXEMPLU S.R.L." }] });
    expect(await client.getRequest(REQUEST_ID)).toMatchObject({ ok: true, request: { id: REQUEST_ID }, documents: [{ fileName: expect.any(String) }] });
    expect(await client.listCalculationNotes({ page: 0, size: 5 })).toMatchObject({ ok: true, count: 0 });
    expect(await client.listInvoices({ from: "2027-01-01", to: "2027-01-31" })).toMatchObject({ ok: true, window: { from: "2027-01-01", to: "2027-01-31" }, items: [{ id: "i1" }] });

    expect(calls.length).toBeGreaterThanOrEqual(5);
    expect(calls.every((c) => c.url.startsWith(PORTAL) && c.authorization === bearerOf(session))).toBe(true);
    expect(changes).toEqual([]);
    expect(client.session()).toBe(session);
  });

  it("refreshes an access token that has expired, and hands the new session to onSession before the read returns", async () => {
    const { state, routes } = keycloak();
    const calls = fakeNetwork({ ...routes, ...portalRoutes });
    const stale = sessionOf("ana", { accessExpEpoch: NOW - 5 });
    const changes: Session[] = [];
    const client = makeOnrcClient({
      session: stale,
      now: () => NOW,
      onSession: async (next) => {
        await Promise.resolve();
        changes.push(next);
      },
    });

    await client.listRequests();
    await client.listInvoices();

    expect(state.refreshed).toHaveLength(1);
    expect(state.refreshed[0]?.form).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-of-ana", client_id: "frontoffice-app" });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ refreshToken: "refresh-1", obtainedAtEpoch: NOW, accessExpEpoch: NOW + 300 });
    expect(client.session()).toBe(changes[0]);
    const portalCalls = calls.filter((c) => c.url.startsWith(API));
    expect(portalCalls.every((c) => c.authorization === bearerOf(changes[0] as Session))).toBe(true);
  });

  it("answers needs_login without any network call when the refresh token is past its expiry", async () => {
    const calls = fakeNetwork({ ...keycloak().routes, ...portalRoutes });
    const dead = sessionOf("ana", { accessExpEpoch: NOW - 5, refreshExpEpoch: NOW - 1 });
    expect(isRefreshExpired(dead, NOW)).toBe(true);
    const failure = await errorOf(() => makeOnrcClient({ session: dead, now: () => NOW }).listRequests());
    expect(failure).toMatchObject({ kind: "needs_login", reason: "expired" });
    expect(calls).toHaveLength(0);
  });

  it("marks the session expired through onSession when Keycloak says it is over", async () => {
    fakeNetwork({ [`POST ${TOKEN_URL}`]: () => json({ error: "invalid_grant", error_description: "Session not active" }, 400), ...portalRoutes });
    const changes: Session[] = [];
    const client = makeOnrcClient({ session: sessionOf("ana", { accessExpEpoch: NOW - 5 }), now: () => NOW, onSession: (next) => void changes.push(next) });
    const thrown = await client.listRequests().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(asAppError(thrown)).toMatchObject({ kind: "needs_login", reason: "expired" });
    expect(changes).toHaveLength(1);
    expect(isRefreshExpired(changes[0] as Session, NOW)).toBe(true);
  });

  it("keeps two accounts in one process apart: their own bearer, their own refresh, their own onSession", async () => {
    const { state, routes } = keycloak();
    const calls = fakeNetwork({ ...routes, ...portalRoutes });
    const ana = sessionOf("ana");
    const dan = sessionOf("dan", { accessExpEpoch: NOW - 5 });
    const anaChanges: Session[] = [];
    const danChanges: Session[] = [];
    const forAna = makeOnrcClient({ session: ana, now: () => NOW, onSession: (next) => void anaChanges.push(next) });
    const forDan = makeOnrcClient({ session: dan, now: () => NOW, onSession: (next) => void danChanges.push(next) });

    await Promise.all([forAna.listRequests(), forDan.listRequests(), forAna.listInvoices(), forDan.listInvoices()]);

    expect(anaChanges).toEqual([]);
    expect(forAna.session()).toBe(ana);
    expect(state.refreshed.map((c) => c.form?.["refresh_token"])).toEqual(["refresh-of-dan"]);
    expect(danChanges).toHaveLength(1);
    const withBearer = (token: string) => calls.filter((c) => c.url.startsWith(API) && c.authorization === token).length;
    expect(withBearer(bearerOf(ana))).toBe(2);
    expect(withBearer(bearerOf(danChanges[0] as Session))).toBe(2);
    expect(withBearer(bearerOf(dan))).toBe(0);
  });

  it("reports a session without a token in it", () => {
    const description = describeSession(sessionOf("ana"), NOW);
    expect(description).toMatchObject({ isAccessExpired: false, isRefreshExpired: false, refreshTokenRemainingMinutes: 30 });
    expect(JSON.stringify(description)).not.toContain("refresh-of-ana");
  });

  it("points at another portal when asked to, with the same defaults otherwise", async () => {
    const calls = fakeNetwork({ "GET https://portal.example.test/api/v1/portal-core/interf/requests/v2": () => REQUESTS_PAGE });
    await makeOnrcClient({ session: sessionOf("ana"), now: () => NOW, portal: "https://portal.example.test/" }).listRequests();
    expect(calls.map((c) => new URL(c.url).origin)).toEqual(["https://portal.example.test"]);
  });
});

describe("the onrc library: the sign-in, driven by the caller", () => {
  it("begins with a pending login the caller keeps, and completes it into a session without touching any state of its own", async () => {
    const { state, routes } = keycloak();
    fakeNetwork(routes);
    const login = makeOnrcLogin({ now: () => NOW });

    const begun = login.begin();
    const url = new URL(begun.url);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/protocol/openid-connect/auth`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: "frontoffice-app", redirect_uri: REDIRECT, response_type: "code", response_mode: "query", scope: "openid", code_challenge_method: "S256", state: begun.pending.state });
    expect(challengeOf(begun.pending.verifier)).toBe(url.searchParams.get("code_challenge"));
    expect(begun.redirectUri).toBe(REDIRECT);
    expect(begun.expiresAtEpoch).toBe(NOW + 15 * 60);
    expect(begun.url).not.toContain(begun.pending.verifier);

    const session = await login.complete(begun.pending, `${REDIRECT}?state=${begun.pending.state}&code=code-ok`);
    expect(session).toMatchObject({ refreshToken: "refresh-1", obtainedAtEpoch: NOW, accessExpEpoch: NOW + 300, refreshExpEpoch: NOW + 1800 });
    expect(state.refreshed).toHaveLength(0);
  });

  it("spends the code only for the begun login, and only in time", async () => {
    const calls = fakeNetwork(keycloak().routes);
    const login = makeOnrcLogin({ now: () => NOW });
    const { pending } = login.begin();

    expect(await errorOf(() => login.complete(pending, `${REDIRECT}?state=someone-elses&code=code-ok`))).toMatchObject({ kind: "input" });
    expect(await errorOf(() => login.complete(pending, `${REDIRECT}?state=${pending.state}&error=access_denied`))).toMatchObject({ kind: "input", message: expect.stringContaining("access_denied") });
    expect(await errorOf(() => makeOnrcLogin({ now: () => NOW + 16 * 60 }).complete(pending, `${REDIRECT}?state=${pending.state}&code=code-ok`))).toMatchObject({ kind: "input", message: expect.stringContaining("15 minutes") });
    expect(await errorOf(() => login.complete(pending, "not an address"))).toMatchObject({ kind: "input" });
    expect(calls).toHaveLength(0);

    expect(await errorOf(() => login.complete(pending, `${REDIRECT}?state=${pending.state}&code=spent`))).toMatchObject({ kind: "needs_login" });
    expect(calls).toHaveLength(1);
  });

  it("gives each begun login its own state and verifier", () => {
    const login = makeOnrcLogin({ now: () => NOW });
    const [a, b] = [login.begin(), login.begin()];
    expect(a.pending.state).not.toBe(b.pending.state);
    expect(a.pending.verifier).not.toBe(b.pending.verifier);
  });
});

describe("the onrc library: no disk, no process-wide state", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = resolve(here, "../src");

  /** Every module the library reaches through relative imports. */
  const reachable = (entry: string): string[] => {
    const seen = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/from "(\.[^"]+)\.js"/g)) visit(resolve(dirname(file), `${m[1]}.ts`));
    };
    visit(entry);
    return [...seen];
  };

  it("reaches no module that writes a file, takes a lock or reads the environment's state directory", () => {
    const modules = reachable(join(src, "library.ts"));
    expect(modules.length).toBeGreaterThan(8);
    const offending = modules.flatMap((file) => {
      const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      return /node:fs|writeFile|withFileLock|storedFile|pendingPkceAuthorizationFile|startKeepalive|setInterval|setTimeout/.test(text) ? [file] : [];
    });
    expect(offending).toEqual([]);
  });

  it("is published as the package's ./library entry", () => {
    const manifest = JSON.parse(readFileSync(resolve(here, "../package.json"), "utf8")) as { exports: Record<string, unknown> };
    expect(manifest.exports["./library"]).toEqual({ types: "./dist/library.d.ts", default: "./dist/library.js" });
  });
});

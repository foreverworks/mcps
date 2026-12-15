import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { withoutTrailingSlashes } from "@foreverworks/mcp-kit";
import { exportJWK, generateKeyPair } from "jose";
import Provider, { errors, type Configuration, type KoaContextWithOIDC } from "oidc-provider";

import { loginPage } from "./loginPage.js";
import { passwordMatches } from "./password.js";
import type { IssuerSettings } from "./settings.js";

/**
 * A throwaway OAuth 2.1 authorization server, on oidc-provider, with what an
 * MCP client such as Claude needs to sign in to an MCP server: discovery at
 * both RFC 8414 and OpenID addresses, dynamic client registration, S256 PKCE,
 * resource indicators (RFC 8707) whose access tokens are JWTs for that
 * resource, and refresh tokens. One user, whose password is checked against a
 * scrypt hash; consent is given by signing in.
 *
 * Everything lives in memory: the signing keys are made at start, so a
 * restart forgets every client and token, and clients register again. That is
 * the point of a test server, and the reason never to put real users behind it.
 */

export type Issuer = { readonly url: string; readonly port: number; readonly close: () => Promise<void> };

const INTERACTION = /^\/interaction\/([A-Za-z0-9_-]{1,64})(\/login)?$/;
const MAX_FORM_BYTES = 8 * 1024;
const FAILED_LOGIN_DELAY_MS = 1000;

const signingKeys = async (): Promise<Record<string, unknown>[]> => {
  const ec = await generateKeyPair("ES256", { extractable: true });
  const rsa = await generateKeyPair("RS256", { extractable: true });
  return [
    { ...(await exportJWK(ec.privateKey)), kid: `es-${randomBytes(6).toString("hex")}`, alg: "ES256", use: "sig" },
    { ...(await exportJWK(rsa.privateKey)), kid: `rs-${randomBytes(6).toString("hex")}`, alg: "RS256", use: "sig" },
  ];
};

const configuration = (settings: IssuerSettings, jwks: Record<string, unknown>[]): Configuration => ({
  clients: [],
  jwks: { keys: jwks } as Configuration["jwks"],
  cookies: { keys: [randomBytes(32).toString("base64url")] },
  scopes: ["openid", "offline_access"],
  claims: { openid: ["sub"] },
  clientDefaults: { grant_types: ["authorization_code", "refresh_token"], id_token_signed_response_alg: "ES256", response_types: ["code"], token_endpoint_auth_method: "none" },
  pkce: { required: () => true },
  features: {
    devInteractions: { enabled: false },
    registration: { enabled: true },
    revocation: { enabled: true },
    resourceIndicators: {
      enabled: true,
      defaultResource: () => settings.resources[0]!,
      useGrantedResource: () => true,
      getResourceServerInfo: (_ctx, resourceIndicator) => {
        if (!settings.resources.includes(withoutTrailingSlashes(resourceIndicator))) throw new errors.InvalidTarget(`this server issues tokens only for ${settings.resources.join(", ")}`);
        return { scope: RESOURCE_SCOPE, audience: resourceIndicator, accessTokenTTL: settings.accessTokenTtl, accessTokenFormat: "jwt", jwt: { sign: { alg: "ES256" } } };
      },
    },
  },
  findAccount: (_ctx, id) => (id === settings.user ? { accountId: id, claims: () => ({ sub: id }) } : undefined),
  issueRefreshToken: (_ctx, client) => client.grantTypeAllowed("refresh_token"),
  interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
  ttl: { AccessToken: settings.accessTokenTtl, AuthorizationCode: 60, Grant: 86400, IdToken: 3600, Interaction: 600, RefreshToken: 86400, Session: 3600 },
});

/** The scope every token carries for the resource; a request that names none gets it. */
const RESOURCE_SCOPE = "mcp";

/**
 * Two things clients do that oidc-provider does not expect: read discovery at
 * the RFC 8414 address before the OpenID one (both answer the same document),
 * and ask for no scope at all when the MCP server names none, which would end
 * in access_denied; such a request is taken as asking for the resource's scope.
 */
const clientHabits = async (ctx: KoaContextWithOIDC, next: () => Promise<void>): Promise<void> => {
  if (ctx.path === "/.well-known/oauth-authorization-server") ctx.path = "/.well-known/openid-configuration";
  if (ctx.method === "GET" && ctx.path === "/auth" && (ctx.query.scope === undefined || ctx.query.scope === "")) ctx.query = { ...ctx.query, scope: RESOURCE_SCOPE };
  await next();
};

const readForm = (req: IncomingMessage): Promise<URLSearchParams> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_FORM_BYTES) {
        reject(new Error("form too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });

/**
 * No `form-action`: Chrome holds every redirect that follows a form to it, and
 * this form's redirects end at the client's callback, on the client's origin.
 * With `form-action 'self'` the browser drops the sign-in without a word.
 */
const PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

const sendHtml = (res: ServerResponse, status: number, html: string): void => {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": PAGE_POLICY });
  res.end(html);
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const startIssuer = async (settings: IssuerSettings, log: (line: string) => void = (line) => console.error(line)): Promise<Issuer> => {
  const provider = new Provider(settings.issuer, configuration(settings, await signingKeys()));
  provider.proxy = true;
  provider.use(clientHabits);

  if (settings.redirectUris !== undefined) {
    const allowed = new Set(settings.redirectUris);
    const original = provider.Client.prototype.redirectUriAllowed;
    provider.Client.prototype.redirectUriAllowed = function redirectUriAllowed(this: InstanceType<typeof provider.Client>, uri: string): boolean {
      return allowed.has(uri) && original.call(this, uri);
    };
  }
  provider.on("registration_create.success", (_ctx, client) => log(`registered client ${client.clientId} (${String(client.clientName ?? "no name")})`));
  provider.on("grant.success", (ctx) => log(`token issued to client ${ctx.oidc.client?.clientId ?? "?"}`));
  provider.on("server_error", (_ctx, error) => log(`server error: ${error.message}`));
  provider.on("authorization.error", (_ctx, error) => log(`authorization refused: ${error.message}${"error_description" in error ? `: ${String(error.error_description)}` : ""}`));
  provider.on("grant.error", (_ctx, error) => log(`token refused: ${error.message}${"error_description" in error ? `: ${String(error.error_description)}` : ""}`));

  /** Consent comes with signing in: the grant covers what the client asked for, with no second page. */
  const consent = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const details = await provider.interactionDetails(req, res);
    const accountId = details.session?.accountId ?? settings.user;
    const clientId = String(details.params.client_id);
    const grant = details.grantId === undefined ? new provider.Grant({ accountId, clientId }) : await provider.Grant.find(details.grantId);
    if (grant === undefined) throw new Error("the grant of this sign-in expired");
    const missing = details.prompt.details as { missingOIDCScope?: string[]; missingOIDCClaims?: string[]; missingResourceScopes?: Record<string, string[]> };
    if (missing.missingOIDCScope !== undefined) grant.addOIDCScope(missing.missingOIDCScope.join(" "));
    if (missing.missingOIDCClaims !== undefined) grant.addOIDCClaims(missing.missingOIDCClaims);
    for (const [indicator, scopes] of Object.entries(missing.missingResourceScopes ?? {})) grant.addResourceScope(indicator, scopes.join(" "));
    const grantId = await grant.save();
    await provider.interactionFinished(req, res, { consent: { grantId } }, { mergeWithLastSubmission: true });
  };

  const interaction = async (req: IncomingMessage, res: ServerResponse, posted: boolean): Promise<void> => {
    const details = await provider.interactionDetails(req, res);
    if (details.prompt.name !== "login") {
      await consent(req, res);
      return;
    }
    const client = await provider.Client.find(String(details.params.client_id));
    const page = (error?: string): string =>
      loginPage({ action: `/interaction/${details.uid}/login`, client: String(client?.clientName ?? client?.clientId ?? "an application"), resource: String(details.params.resource ?? settings.resources[0]), error });
    if (!posted) {
      sendHtml(res, 200, page());
      return;
    }
    const form = await readForm(req);
    const user = form.get("username") ?? "";
    const ok = (await passwordMatches(form.get("password") ?? "", settings.password)) && user === settings.user;
    if (!ok) {
      log("a sign-in failed");
      await sleep(FAILED_LOGIN_DELAY_MS);
      sendHtml(res, 401, page("That user name and password do not match."));
      return;
    }
    log(`the test user signed in for client ${String(details.params.client_id)}`);
    await provider.interactionFinished(req, res, { login: { accountId: settings.user } }, { mergeWithLastSubmission: false });
  };

  const handler = provider.callback();
  const server = createServer((req, res) => {
    const match = INTERACTION.exec(new URL(req.url ?? "/", "http://local").pathname);
    if (match === null) {
      handler(req, res);
      return;
    }
    const posted = match[2] !== undefined;
    if (posted !== (req.method === "POST") || (!posted && req.method !== "GET")) {
      res.writeHead(405).end();
      return;
    }
    interaction(req, res, posted).catch((error: unknown) => {
      log(`interaction failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) sendHtml(res, 400, loginPage({ action: "", client: "", resource: "", error: "This sign-in has expired or was already used. Start again from your application." }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.port, settings.host, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  log(`oauth-testbed issuer ${settings.issuer} listening on ${settings.host}:${port}, tokens for ${settings.resources.join(", ")}`);
  return { url: settings.issuer, port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
};

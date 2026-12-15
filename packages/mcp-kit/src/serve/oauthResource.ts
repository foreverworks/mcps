import { createHash } from "node:crypto";

import { type AuthInfo, OAuthError, OAuthErrorCode, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { createRemoteJWKSet, decodeProtectedHeader, type JWTPayload, jwtVerify } from "jose";

import { liveFetch } from "../liveFetch.js";
import { authorizationServerUrls, isSecureUrl, protectedResourceUrl } from "../oauthDiscovery.js";
import { readSecret } from "../secret.js";
import { hostPort, type PublicHost } from "./public.js";

/**
 * Sign-in with OAuth, as the MCP specification asks of a server reached over
 * the network: this server is an OAuth 2.1 resource server, and an
 * authorization server somebody else runs (Keycloak, Auth0, WorkOS, Stytch, a
 * company's own) signs people in and issues the tokens.
 *
 * What it does, in the order a client meets it:
 *
 * 1. A request without a valid token gets 401 with
 *    `WWW-Authenticate: Bearer resource_metadata="<url>"` (RFC 9728 5.1).
 * 2. That URL, `/.well-known/oauth-protected-resource<path>`, answers the
 *    Protected Resource Metadata: this server's `resource` (its public URL,
 *    exactly as clients reach it) and the one authorization server it trusts.
 * 3. The client signs the person in there (PKCE, the RFC 8707 `resource`) and
 *    comes back with an access token.
 * 4. Each request's token is checked here: a JWT against the issuer's published
 *    keys (RFC 8414 discovery, then `jwks_uri`), or, for an issuer that hands
 *    out opaque tokens, by asking its introspection endpoint (RFC 7662). Either
 *    way the issuer, the audience (this server, never another: no token
 *    passthrough), the expiry and the required scopes must hold.
 * 5. The token's subject (`sub`, else the client id) becomes the caller's name
 *    for the guard, the audit line, the rate limit and `MCP_CLIENT_MAX_ACCESS`,
 *    and tools read the whole identity with `callerIdentity()`.
 *
 * Nothing here registers clients or shows a consent page: that is the
 * authorization server's product, and the SDK froze its own for that reason.
 */

/** What MCP_HTTP_OAUTH_* configure, read at startup; the introspection secret is read later, in `makeVerifier`. */
export type OAuthResource = {
  /** MCP_HTTP_OAUTH_ISSUER: the authorization server, as its metadata names itself. */
  readonly issuer: string;
  /** MCP_HTTP_OAUTH_RESOURCE: this server's public URL, exactly as a client connects to it. */
  readonly resource: string;
  /** MCP_HTTP_OAUTH_AUDIENCE: what the tokens' `aud` must hold; the resource unless set. */
  readonly audience: string;
  /** MCP_HTTP_OAUTH_SCOPES: what every token must carry, also advertised as `scopes_supported`. */
  readonly scopes: readonly string[];
  /** MCP_HTTP_OAUTH_INTROSPECTION_CLIENT_ID: when set, tokens are introspected instead of read as JWTs. */
  readonly introspectionClientId?: string;
};

/** Every variable this mode reads, for the checks that refuse a mix with another mode. */
const RESOURCE_SERVER_VARIABLES = [
  "MCP_HTTP_OAUTH_ISSUER",
  "MCP_HTTP_OAUTH_RESOURCE",
  "MCP_HTTP_OAUTH_AUDIENCE",
  "MCP_HTTP_OAUTH_SCOPES",
  "MCP_HTTP_OAUTH_INTROSPECTION_CLIENT_ID",
  "MCP_HTTP_OAUTH_INTROSPECTION_SECRET",
  "MCP_HTTP_OAUTH_INTROSPECTION_SECRET_FILE",
] as const;

const INTROSPECTION_SECRET = { file: "MCP_HTTP_OAUTH_INTROSPECTION_SECRET_FILE", value: "MCP_HTTP_OAUTH_INTROSPECTION_SECRET" } as const;

/** Asymmetric algorithms only: a shared-secret HS256 token would mean this server holds the key that mints tokens. */
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA", "Ed25519"];
/** Clocks drift: a JWT is taken from this long before its `nbf` (the SDK refuses any token past its `exp`, with no tolerance). */
const CLOCK_TOLERANCE_SEC = 30;
/**
 * How long an introspection answer is reused, so that a stream of requests
 * carrying junk tokens does not become a stream of requests to the
 * authorization server under this server's client: a refusal for this long, an
 * active token until this long has passed or it expires, whichever is first.
 */
const INTROSPECTION_CACHE_MS = 60_000;
const INTROSPECTION_CACHE_MAX = 10_000;
const TIMEOUT_MS = 10_000;
/** A failed discovery is tried again on the next request, but not more often than this. */
const DISCOVERY_RETRY_MS = 30_000;

/** The errors name the variable and never quote it: they end in the log, and an address can carry a password. */
const plainUrl = (name: string, raw: string): URL => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} is not a URL: write it in full, with its https://`);
  }
  if (!isSecureUrl(url.href)) throw new Error(`${name} is not an https address (plain http only on a loopback host, for a test)`);
  if (url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error(`${name} carries a query, a fragment or credentials: write the plain address`);
  }
  return url;
};

/**
 * MCP_HTTP_OAUTH_*, or undefined when MCP_HTTP_OAUTH_ISSUER is unset. The
 * resource is kept as written, less one trailing slash, since a client compares
 * it as a string with the URL it connected to (RFC 9728 3.3).
 */
export const oauthResourceFrom = (env: NodeJS.ProcessEnv): OAuthResource | undefined => {
  const issuerRaw = env["MCP_HTTP_OAUTH_ISSUER"]?.trim();
  if (!issuerRaw) {
    const stray = RESOURCE_SERVER_VARIABLES.filter((name) => env[name]?.trim());
    if (stray.length > 0) throw new Error(`${stray.join(" and ")} set without MCP_HTTP_OAUTH_ISSUER: name the authorization server that signs people in`);
    return undefined;
  }
  const resourceRaw = env["MCP_HTTP_OAUTH_RESOURCE"]?.trim();
  if (!resourceRaw) {
    throw new Error("MCP_HTTP_OAUTH_ISSUER is set without MCP_HTTP_OAUTH_RESOURCE: write this server's public URL, exactly as clients connect to it (https://mcp.example.com/mcp)");
  }
  plainUrl("MCP_HTTP_OAUTH_ISSUER", issuerRaw);
  const resourceUrl = plainUrl("MCP_HTTP_OAUTH_RESOURCE", resourceRaw);
  if (resourceUrl.pathname === "/") throw new Error("MCP_HTTP_OAUTH_RESOURCE has no path: write the URL of the MCP route itself (https://mcp.example.com/mcp)");
  const resource = resourceRaw.replace(/\/$/, "");
  const audience = env["MCP_HTTP_OAUTH_AUDIENCE"]?.trim() || resource;
  const scopes = (env["MCP_HTTP_OAUTH_SCOPES"] ?? "").split(/[\s,]+/).filter((s) => s !== "");
  const introspectionClientId = env["MCP_HTTP_OAUTH_INTROSPECTION_CLIENT_ID"]?.trim();
  const secretSet = Boolean(env[INTROSPECTION_SECRET.file]?.trim() || env[INTROSPECTION_SECRET.value]?.trim());
  if (secretSet && !introspectionClientId) throw new Error("an introspection secret is set without MCP_HTTP_OAUTH_INTROSPECTION_CLIENT_ID: name the client it belongs to");
  return {
    issuer: issuerRaw.replace(/\/$/, ""),
    resource,
    audience,
    scopes,
    ...(introspectionClientId ? { introspectionClientId } : {}),
  };
};

/** The resource's own host, which the listener answers as a public name besides the loopback ones. */
export const resourceHostOf = (oauth: OAuthResource): PublicHost | undefined => {
  const url = new URL(oauth.resource);
  const host = hostPort(url.host);
  if (host === undefined) return undefined;
  return { name: host.name, port: host.port ?? (url.protocol === "https:" ? 443 : 80) };
};

/** Where the metadata document lives (RFC 9728 3.1), the URL the 401 names. */
export const resourceMetadataUrlFor = (oauth: OAuthResource): string => protectedResourceUrl(oauth.resource);

/**
 * The paths the metadata answers on at this listener: the one RFC 9728 derives
 * from the resource, the same for the listener's own route (a proxy that maps
 * `/bnr` to `/mcp` forwards one or the other), and the bare one some clients
 * try first.
 */
export const metadataPathsFor = (oauth: OAuthResource, routePath: string): readonly string[] => {
  const base = "/.well-known/oauth-protected-resource";
  return [...new Set([new URL(resourceMetadataUrlFor(oauth)).pathname, `${base}${routePath}`, base])];
};

/** The Protected Resource Metadata document (RFC 9728 2). */
export const resourceMetadataOf = (oauth: OAuthResource, name: string): Readonly<Record<string, unknown>> => ({
  resource: oauth.resource,
  authorization_servers: [oauth.issuer],
  bearer_methods_supported: ["header"],
  ...(oauth.scopes.length === 0 ? {} : { scopes_supported: oauth.scopes }),
  resource_name: name,
});

/** Who called, as the authorization server vouched for it. Tools read it with `callerIdentity()`. */
export type CallerIdentity = {
  /** The token's `sub`, else its client id: the person (or machine) signed in. */
  readonly subject: string;
  readonly issuer: string;
  /** The OAuth client the person signed in through (Claude, ChatGPT, an IDE), when the token says. */
  readonly clientId?: string;
  readonly scopes: readonly string[];
  /** Seconds since the epoch. */
  readonly expiresAt: number;
};

const record = (value: unknown): Readonly<Record<string, unknown>> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const audiencesOf = (value: unknown): readonly string[] => (typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
const sameUrl = (a: string, b: string): boolean => a.replace(/\/$/, "") === b.replace(/\/$/, "");
/** `scope` as RFC 8693 and 9068 write it (one string), or `scp` as Entra and Okta do (a list or a string). */
const scopesOf = (claims: Readonly<Record<string, unknown>>): readonly string[] => {
  const raw = claims["scope"] ?? claims["scp"];
  if (typeof raw === "string") return raw.split(" ").filter((s) => s !== "");
  return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string") : [];
};

const invalid = (message: string): never => {
  throw new OAuthError(OAuthErrorCode.InvalidToken, message);
};

/** The identity of a token whose checks passed, from its claims or its introspection answer. */
const identityOf = (claims: Readonly<Record<string, unknown>>, issuer: string): CallerIdentity => {
  const clientId = text(claims["client_id"]) ?? text(claims["azp"]);
  const subject = text(claims["sub"]) ?? clientId ?? invalid("the token names neither a subject nor a client");
  const exp = claims["exp"];
  if (typeof exp !== "number" || !Number.isFinite(exp)) return invalid("the token has no expiry");
  return { subject, issuer, ...(clientId === undefined ? {} : { clientId }), scopes: scopesOf(claims), expiresAt: exp };
};

type Discovered = { readonly jwksUri?: string; readonly introspectionEndpoint?: string };

const discover = async (fetchImpl: typeof fetch, issuer: string): Promise<Discovered> => {
  for (const url of authorizationServerUrls(issuer)) {
    const response = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" }).catch(() => undefined);
    if (response === undefined || !response.ok) continue;
    const found = record(await response.json().catch(() => undefined));
    const named = text(found["issuer"]);
    if (named === undefined) continue;
    // RFC 8414 3.3: the document must name the issuer it was asked for, or it is another server's.
    if (!sameUrl(named, issuer)) throw new Error(`the metadata at ${url} names the issuer ${named}, not ${issuer}`);
    const jwksUri = text(found["jwks_uri"]);
    const introspectionEndpoint = text(found["introspection_endpoint"]);
    for (const endpoint of [jwksUri, introspectionEndpoint]) {
      if (endpoint !== undefined && !isSecureUrl(endpoint)) throw new Error(`the issuer's metadata names ${endpoint}, which is not an https address`);
    }
    return { ...(jwksUri === undefined ? {} : { jwksUri }), ...(introspectionEndpoint === undefined ? {} : { introspectionEndpoint }) };
  }
  throw new Error(`no authorization server metadata found for ${issuer} (tried ${authorizationServerUrls(issuer).join(", ")})`);
};

/**
 * One discovery shared by every request. A failure is answered as such until
 * DISCOVERY_RETRY_MS after it, and the first request after that tries again. A
 * success is kept for the life of the process: a new `jwks_uri` takes a restart
 * (the keys behind one are refetched by jose as they rotate).
 */
const discoveryOnce = (fetchImpl: typeof fetch, issuer: string, log: (line: string) => void): (() => Promise<Discovered>) => {
  let state: { readonly result: Promise<Discovered>; failedAt?: number } | undefined;
  const start = (): NonNullable<typeof state> => {
    const fresh: NonNullable<typeof state> = { result: discover(fetchImpl, issuer) };
    fresh.result.catch((error: unknown) => {
      fresh.failedAt = Date.now();
      log(`oauth: discovery of ${issuer} failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return fresh;
  };
  return async () => {
    if (state === undefined || (state.failedAt !== undefined && Date.now() - state.failedAt >= DISCOVERY_RETRY_MS)) state = start();
    try {
      return await state.result;
    } catch {
      throw new OAuthError(OAuthErrorCode.ServerError, "the authorization server could not be reached; try again shortly");
    }
  };
};

/** A bounded memory of introspection answers, keyed by the token's hash, never the token. */
const answerCache = <T>(): { readonly get: (key: string) => T | undefined; readonly put: (key: string, value: T, untilMs: number) => void } => {
  const entries = new Map<string, { readonly value: T; readonly until: number }>();
  return {
    get: (key) => {
      const hit = entries.get(key);
      if (hit === undefined) return undefined;
      if (hit.until > Date.now()) return hit.value;
      entries.delete(key);
      return undefined;
    },
    put: (key, value, until) => {
      entries.delete(key);
      if (entries.size >= INTROSPECTION_CACHE_MAX) entries.delete(entries.keys().next().value as string);
      entries.set(key, { value, until });
    },
  };
};

const tokenKey = (token: string): string => createHash("sha256").update(token).digest("base64url");

export type VerifierOptions = {
  readonly env: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly log?: (line: string) => void;
};

/**
 * The token check, as the SDK's bearer helpers take it. `AuthInfo.extra.identity`
 * carries the CallerIdentity; `resource` is set only once the audience held.
 */
export const makeVerifier = async (oauth: OAuthResource, options: VerifierOptions): Promise<OAuthTokenVerifier> => {
  const fetchImpl = options.fetch ?? liveFetch;
  const log = options.log ?? ((line: string) => console.error(line));
  const discovered = discoveryOnce(fetchImpl, oauth.issuer, log);
  const authInfoOf = (token: string, identity: CallerIdentity): AuthInfo => ({
    token,
    clientId: identity.clientId ?? identity.subject,
    scopes: [...identity.scopes],
    expiresAt: identity.expiresAt,
    resource: new URL(oauth.resource),
    extra: { identity },
  });

  if (oauth.introspectionClientId !== undefined) {
    const clientId = oauth.introspectionClientId;
    const secret = await readSecret(options.env, INTROSPECTION_SECRET, (message) => {
      throw new Error(message);
    });
    if (secret === undefined) throw new Error("MCP_HTTP_OAUTH_INTROSPECTION_CLIENT_ID is set without its secret: set MCP_HTTP_OAUTH_INTROSPECTION_SECRET_FILE");
    const basic = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString("base64")}`;
    const answers = answerCache<{ readonly identity: CallerIdentity } | { readonly refused: string }>();
    const introspect = async (token: string): Promise<{ readonly identity: CallerIdentity } | { readonly refused: string }> => {
        const { introspectionEndpoint } = await discovered();
        if (introspectionEndpoint === undefined) throw new OAuthError(OAuthErrorCode.ServerError, "the authorization server publishes no introspection endpoint");
        const response = await fetchImpl(introspectionEndpoint, {
          method: "POST",
          headers: { authorization: basic, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: new URLSearchParams({ token, token_type_hint: "access_token" }).toString(),
          signal: AbortSignal.timeout(TIMEOUT_MS),
          redirect: "error",
        }).catch(() => undefined);
        if (response === undefined || !response.ok) {
          log(`oauth: introspection answered ${response === undefined ? "nothing" : String(response.status)}`);
          throw new OAuthError(OAuthErrorCode.ServerError, "the authorization server did not answer the token check");
        }
        const claims = record(await response.json().catch(() => undefined));
        if (claims["active"] !== true) return { refused: "the token is not active" };
        const issued = text(claims["iss"]);
        if (issued !== undefined && !sameUrl(issued, oauth.issuer)) return { refused: "the token was issued by another authorization server" };
        if (!audiencesOf(claims["aud"]).some((aud) => sameUrl(aud, oauth.audience))) return { refused: "the token was issued for another resource" };
        try {
          const identity = identityOf(claims, oauth.issuer);
          return identity.expiresAt * 1000 <= Date.now() ? { refused: "the token has expired" } : { identity };
        } catch (thrown: unknown) {
          return { refused: thrown instanceof Error ? thrown.message : "the token could not be verified" };
        }
    };
    return {
      verifyAccessToken: async (token) => {
        const key = tokenKey(token);
        const known = answers.get(key);
        const answer = known ?? (await introspect(token));
        if (known === undefined) {
          const until = "identity" in answer ? Math.min(Date.now() + INTROSPECTION_CACHE_MS, answer.identity.expiresAt * 1000) : Date.now() + INTROSPECTION_CACHE_MS;
          answers.put(key, answer, until);
        }
        return "identity" in answer ? authInfoOf(token, answer.identity) : invalid(answer.refused);
      },
    };
  }

  let keys: { readonly uri: string; readonly set: ReturnType<typeof createRemoteJWKSet> } | undefined;
  return {
    verifyAccessToken: async (token) => {
      // Only a JWS: a JWE, or a token that is no JWT at all, is for an introspecting server.
      try {
        decodeProtectedHeader(token);
      } catch {
        return invalid("the token is not a signed JWT (for an authorization server that issues opaque tokens, configure introspection)");
      }
      const { jwksUri } = await discovered();
      if (jwksUri === undefined) throw new OAuthError(OAuthErrorCode.ServerError, "the authorization server publishes no jwks_uri");
      if (keys?.uri !== jwksUri) keys = { uri: jwksUri, set: createRemoteJWKSet(new URL(jwksUri), { timeoutDuration: TIMEOUT_MS }) };
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, keys.set, {
          issuer: [oauth.issuer, `${oauth.issuer}/`],
          algorithms: ALGORITHMS,
          clockTolerance: CLOCK_TOLERANCE_SEC,
          requiredClaims: ["exp"],
        }));
      } catch (thrown: unknown) {
        const reason = joseReason(thrown);
        if (reason !== undefined) return invalid(reason);
        // The keys could not be fetched (a timeout, a non-200, a network failure): the token may be fine.
        log(`oauth: the issuer's keys could not be read: ${(thrown as { readonly code?: unknown } | null)?.code ?? (thrown instanceof Error ? thrown.message : "unknown")}`);
        throw new OAuthError(OAuthErrorCode.ServerError, "the authorization server's keys could not be read; try again shortly");
      }
      if (!audiencesOf(payload.aud).some((aud) => sameUrl(aud, oauth.audience))) return invalid("the token was issued for another resource");
      return authInfoOf(token, identityOf(payload as Readonly<Record<string, unknown>>, oauth.issuer));
    },
  };
};

/**
 * jose's failure, said without the token, when the token is what failed;
 * undefined when the keys could not be had (ERR_JWKS_TIMEOUT, ERR_JOSE_GENERIC
 * for a non-200, a fetch's own error with no code), which says nothing about it.
 */
const joseReason = (thrown: unknown): string | undefined => {
  const code = (thrown as { readonly code?: unknown } | null)?.code;
  switch (code) {
    case "ERR_JWT_EXPIRED":
      return "the token has expired";
    case "ERR_JWT_CLAIM_VALIDATION_FAILED": {
      const claim = (thrown as { readonly claim?: unknown }).claim;
      return claim === "iss" ? "the token was issued by another authorization server" : `the token's ${String(claim)} claim does not hold`;
    }
    case "ERR_JWS_SIGNATURE_VERIFICATION_FAILED":
    case "ERR_JWKS_NO_MATCHING_KEY":
      return "the token's signature is not the issuer's";
    case "ERR_JOSE_ALG_NOT_ALLOWED":
    case "ERR_JOSE_NOT_SUPPORTED":
      return "the token is signed with an algorithm this server does not accept";
    case "ERR_JWS_INVALID":
    case "ERR_JWT_INVALID":
    case "ERR_JWT_CLAIM_INVALID":
    case "ERR_JWKS_MULTIPLE_MATCHING_KEYS":
      return "the token could not be verified";
    default:
      return undefined;
  }
};


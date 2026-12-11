import { readFileSync } from "node:fs";

import { liveFetch, makeHttp, makeThrottle, type HttpFailure, type HttpOptions, type HttpRequest } from "@foreverworks/mcp-kit";

import type { FetchedPage, PortalPort, SearchQuery } from "../app/ports.js";
import { PORTAL_ORIGIN, pagePath } from "../domain/acts.js";
import { asAppError, fail, notFound } from "../domain/errors.js";
import type { ActSummary } from "../domain/types.js";
import { faultOf, isTokenFault, parseSearch, parseToken, searchEnvelope, soapAction, tokenEnvelope } from "./soap.js";

/**
 * The Portal Legislativ (legislatie.just.ro), measured on 2026-12-11:
 *
 * - SOAP at `/apiws/FreeWebService.svc/SOAP`: GetToken, then Search (soap.ts).
 * - Pages at `/Public/DetaliiDocument/<id>` (about 7.6 MB for the Codul fiscal).
 *
 * What the measurements say:
 *
 * - A token lives about a minute. Two probes (searching with one token at
 *   growing ages): the first answered at 20, 40 and 60 s and was refused at
 *   90 s; the second answered at 62 s and was refused at 66 s. A refused token
 *   (an empty one too) answers HTTP 500 with the SOAP fault "TOKEN INVALID SAU
 *   EXPIRAT! REGENERATI TOKEN". The portal gives no expiry with a token, so this
 *   keeps one for TOKEN_KEPT_MS, well under the lifetime seen, and fetches a new
 *   one when a call is refused for the token anyway, once, before giving up.
 * - A document id that does not exist answers HTTP 500 with the portal's
 *   "Error" page (19 KB), after 0.1 to 0.8 s, the same status as the portal's
 *   transient failures. So a page that still fails with 500 after every retry
 *   is checked against the SOAP service: if that answers, the portal is up and
 *   the id is taken as unknown; if it does not, the portal is failing.
 * - Pages are fast for their size: the Codul fiscal's, 7.56 MB, took 4.5 to 5.1 s
 *   to arrive (about 1.6 MB a second), the Codul civil's 6.2 MB 2.7 to 3.7 s, a
 *   small act's page 0.4 s. A SOAP search of ten acts carries their full text
 *   and takes 2.4 to 6.6 s (a title search answered 6 MB).
 * - A garbage token string can make the gateway answer 502 (a retryable status).
 * - The portal refuses some networks: on 2026-12-11, from GitHub's hosted runners
 *   (in the US), the TLS handshake completed and the server then closed the
 *   connection without an HTTP answer, over HTTP/2 and HTTP/1.1 alike. Others
 *   report a 403. Either way the failure says the network may be refused.
 *
 * Requests: an honest User-Agent (curl's default gets a 403), one shared
 * throttle (the portal is a public service of one ministry, not an API with a
 * quota: about one request a second, whoever asks), retries on 429 and 5xx
 * with the kit's backoff.
 */
const SOAP_PATH = "/apiws/FreeWebService.svc/SOAP";

/** How long a token is reused: under the shortest lifetime measured (see above), with room for a slow answer. */
export const TOKEN_KEPT_MS = 45_000;

/** At most one request a second, bursts of none: the first goes at once, the next a second later. */
const PACE = { ratePerSec: 1, burst: 1 } as const;

/** A search answer carries the full text of ten acts (up to 6 MB, 7 s at worst so far). */
const SOAP_TIMEOUT_MS = 60_000;
/** The largest page seen is 7.6 MB and took 5 s; this leaves room for a slow hour. */
const PAGE_TIMEOUT_MS = 120_000;

export const userAgent = (version: string): string => `mcps-legislatie/${version} (+https://github.com/foreverworks/mcps)`;

const packageVersionOf = (): string => {
  // src/infra and dist/infra are both two folders below the package root.
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { readonly version?: unknown };
  return typeof pkg.version === "string" ? pkg.version : "0";
};

/** Thrown inside this module when the portal refuses a token, so the call can be made again with a fresh one. */
const TOKEN_REJECTED = Symbol("token rejected");

const failureFor = (proxied: boolean) => (failure: HttpFailure): never => {
  switch (failure.kind) {
    case "transport":
      return fail({ kind: "api", status: 0, message: failure.message });
    case "outcome_unknown":
    case "rate_limited":
      return fail({ kind: "api", status: failure.status, message: failure.message });
    case "rejected": {
      if (failure.reason === "token") throw TOKEN_REJECTED;
      if (failure.status === 404) return fail(notFound(failure.message));
      const fault = faultOf(failure.body);
      const said = fault === undefined ? failure.message : `${failure.message}: ${fault}`;
      return fail({
        kind: "api",
        status: failure.status,
        message:
          proxied && (failure.status === 401 || failure.status === 403)
            ? `${said}; the proxy in front of the portal (LEGISLATIE_PORTAL_URL) refused the request: check LEGISLATIE_PORTAL_TOKEN`
            : failure.status === 403
              ? `${said}; the Portal Legislativ refuses some networks`
              : said,
      });
    }
  }
};

export type PortalOptions = HttpOptions & {
  readonly fetch?: typeof fetch;
  /** Where the portal is reached: its own origin, or an egress proxy in front of it that keeps its paths. */
  readonly base?: string;
  /** Sent with every request, for a proxy that wants a token; the portal itself needs none. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The server's version, for the User-Agent; read from package.json when absent. */
  readonly version?: string;
  /** Replaces the pace of one request a second (a test's). */
  readonly pace?: { readonly ratePerSec: number; readonly burst: number };
};

export const makePortal = (now: () => number, options: PortalOptions = {}): PortalPort => {
  const { fetch: injected, base = PORTAL_ORIGIN, headers: extra = {}, version = packageVersionOf(), pace = PACE, sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)), timeoutMs, random } = options;
  const send: typeof fetch = injected ?? liveFetch;
  const throttle = makeThrottle(pace, { now, sleep });
  // Every attempt, a retry included, takes its turn in the one queue.
  const paced: typeof fetch = (input, init) => throttle(() => send(input, init));

  const policy = {
    service: "the Portal Legislativ",
    fail: failureFor(base !== PORTAL_ORIGIN),
    fetch: paced,
    sleep,
    ...(random === undefined ? {} : { random }),
    headers: { ...extra, "user-agent": userAgent(version) },
  };
  const soap: HttpRequest = makeHttp({
    ...policy,
    isRetryable: (status, reason) => reason !== "token" && (status === 429 || status >= 500),
    reasonOf: (body) => (isTokenFault(body) ? "token" : undefined),
    attempts: 5,
    timeoutMs: timeoutMs ?? SOAP_TIMEOUT_MS,
  });
  const pages: HttpRequest = makeHttp({
    ...policy,
    isRetryable: (status) => status === 429 || status >= 500,
    attempts: 4,
    timeoutMs: timeoutMs ?? PAGE_TIMEOUT_MS,
  });

  const call = (operation: "GetToken" | "Search", envelope: string): Promise<string> =>
    soap<string>(`${base}${SOAP_PATH}`, {
      method: "POST",
      // Both calls only read: sending one twice changes nothing.
      idempotent: true,
      body: { contentType: "text/xml; charset=utf-8", data: envelope },
      headers: { SOAPAction: soapAction(operation), accept: "text/xml" },
      as: "text",
    }).catch((thrown: unknown) => {
      // A 404 on the service's own address is a broken endpoint, not a missing act.
      const known = asAppError(thrown);
      return known?.kind === "not_found" ? fail({ kind: "api", status: 404, message: known.message }) : Promise.reject(thrown);
    });

  let kept: { readonly at: number; readonly token: Promise<string> } | undefined;

  /** The token in use, or a new one: concurrent callers share one request. */
  const token = (renew: boolean): Promise<string> => {
    if (!renew && kept !== undefined && now() - kept.at < TOKEN_KEPT_MS) return kept.token;
    const mine = { at: now(), token: call("GetToken", tokenEnvelope()).then(parseToken) };
    kept = mine;
    mine.token.catch(() => {
      if (kept === mine) kept = undefined;
    });
    return mine.token;
  };

  const searched = async (query: SearchQuery, renew: boolean): Promise<readonly ActSummary[]> => {
    const used = await token(renew);
    return parseSearch(await call("Search", searchEnvelope(query, used)));
  };

  const search = async (query: SearchQuery): Promise<readonly ActSummary[]> => {
    try {
      return await searched(query, false);
    } catch (thrown) {
      if (thrown !== TOKEN_REJECTED) throw thrown;
    }
    try {
      return await searched(query, true);
    } catch (thrown) {
      return thrown === TOKEN_REJECTED ? fail({ kind: "api", status: 500, message: "the Portal Legislativ refused a token it had just issued" }) : Promise.reject(thrown);
    }
  };

  const ping = async (): Promise<void> => {
    try {
      await token(true);
    } catch (thrown) {
      if (thrown !== TOKEN_REJECTED) throw thrown;
      fail({ kind: "api", status: 500, message: "the Portal Legislativ's token service failed" });
    }
  };

  const page = async (docId: number): Promise<FetchedPage> => {
    const url = `${base}${pagePath(docId)}`;
    const html = await pages<string>(url, { as: "text", headers: { accept: "text/html" } }).catch(async (thrown: unknown) => {
      const known = asAppError(thrown);
      if (known?.kind !== "api" || known.status !== 500) throw thrown;
      // The portal answers an unknown id with a 500 like any failure: if its SOAP service answers, the portal is up.
      await ping();
      return fail(notFound(`the Portal Legislativ has no document ${docId} (it answers 500 for an id that does not exist, and its SOAP service is up)`));
    });
    return { docId, html, fetchedAt: now() };
  };

  return { search, page, ping };
};

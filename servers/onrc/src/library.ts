import { randomBytes } from "node:crypto";

import { bearer, epochNow } from "@foreverworks/mcp-kit";

import { finishLogin, startLogin } from "./app/usecases/login.js";
import type { Clock } from "./app/ports.js";
import { getRequest, type ListArgs, listCalculationNotes, listInvoices, listRequests } from "./app/usecases/requests.js";
import type { PendingLogin } from "./domain/login.js";
import type { Session } from "./domain/session.js";
import { type PortalSettings, portalSettings } from "./infra/config.js";
import { makeGrant, type SessionStore } from "./infra/grant.js";
import { makePortalHttp } from "./infra/http.js";
import { makeLogin } from "./infra/login.js";
import { makeKeycloakClient } from "./infra/oauthClient.js";
import { makePortalApi } from "./infra/portalApi.js";

/**
 * The ONRC portal as a library, for a program that serves many accounts and
 * holds each account's session itself: the session comes in with every call
 * and, when a refresh changes it, goes back out through `onSession`.
 *
 * This is a second, narrow composition root beside the server's
 * (composition.ts). It shares every use case, the portal API, the HTTP client
 * and the Keycloak client with the server; what it leaves out is everything
 * that belongs to one process serving one account: no environment, no state
 * directory, no session or login file, no lock file, no keepalive, no timer.
 * Nothing here writes to disk.
 */

export { describeSession, isRefreshExpired, type Session } from "./domain/session.js";
export { asAppError, type AppError } from "./domain/errors.js";
export type { PendingLogin } from "./domain/login.js";
export type { CalculationNoteView, DocumentView, InvoiceView, RequestSummaryView, RequestView } from "./domain/views.js";
export type { ListArgs } from "./app/usecases/requests.js";

/** Where the portal and its sign-in server are. Every field defaults to the public portal's. */
export type OnrcEndpoints = Partial<PortalSettings>;

export type OnrcLibraryOptions = OnrcEndpoints & {
  /** Seconds since the epoch. Default: the system clock. */
  readonly now?: Clock;
  /** Default: the global `fetch`, looked up at every call. */
  readonly fetch?: typeof fetch;
};

export type OnrcClientOptions = OnrcLibraryOptions & {
  /** This account's session, as the last login or refresh left it. */
  readonly session: Session;
  /**
   * Called with the new session whenever the client refreshed it (a refresh may
   * rotate the refresh token, so the old one may no longer work): persist or seal
   * it before the call that caused it returns. If it throws, that call fails with
   * its error, and the new session is still the one the client holds
   * (`session()`).
   */
  readonly onSession?: (next: Session) => void | Promise<void>;
};

/** What a listing takes: the window (calendar dates in Bucharest, YYYY-MM-DD; default the last 365 days) and the page (from 0; size 1 to 100, default 20). */
export type ListOptions = { readonly from?: string; readonly to?: string; readonly page?: number; readonly size?: number };

const DEFAULT_SIZE = 20;

const listArgs = (options: ListOptions): ListArgs => ({ from: options.from, to: options.to, page: options.page ?? 0, size: options.size ?? DEFAULT_SIZE });

const plumbing = (options: OnrcLibraryOptions) => {
  const settings = portalSettings(options);
  const now = options.now ?? epochNow;
  const fetchOption = options.fetch ? { fetch: options.fetch } : {};
  const client = makeKeycloakClient({ issuer: settings.issuer, clientId: settings.clientId, ...fetchOption });
  return { settings, now, fetchOption, client };
};

/** A session held in memory: the whole store is one variable, and no two callers can race in one process that the token source does not already serialise. */
const memoryStore = (first: Session, onSession: ((next: Session) => void | Promise<void>) | undefined) => {
  const held = { session: first };
  const store: SessionStore = {
    read: async () => held.session,
    write: async (next) => {
      held.session = next;
      await onSession?.(next);
    },
    clear: async () => undefined,
    locked: (fn) => fn(),
  };
  return { store, held };
};

/**
 * One account's reads. Each client holds one session and its own token cache,
 * so any number of clients, for any number of accounts, can live in one
 * process without sharing anything. Reads answer the same objects the server's
 * tools do, and fail with the same tagged errors (`asAppError`; a session the
 * portal no longer honours is `needs_login`).
 */
export const makeOnrcClient = (options: OnrcClientOptions) => {
  const { settings, now, fetchOption, client } = plumbing(options);
  const { store, held } = memoryStore(options.session, options.onSession);
  const { access } = makeGrant({ store, client, now });
  const portal = makePortalApi(makePortalHttp(bearer(access), fetchOption), settings.portal);
  const reads = { portal, now };
  return {
    /** The account's filings ("Cererile mele"), newest first. */
    listRequests: (list: ListOptions = {}) => listRequests(reads, listArgs(list)),
    /** One filing by its id (a UUID from `listRequests`): its summary and the documents in its file. */
    getRequest: (id: string) => getRequest(reads, { id }),
    /** The fee notes ("Notele mele de calcul"). */
    listCalculationNotes: (list: ListOptions = {}) => listCalculationNotes(reads, listArgs(list)),
    /** The invoices ("Facturile mele"), with total, paid and outstanding. */
    listInvoices: (list: ListOptions = {}) => listInvoices(reads, listArgs(list)),
    /** The session as the client holds it now: newer than the one passed in once a refresh happened. */
    session: (): Session => held.session,
  } as const;
};

export type OnrcClient = ReturnType<typeof makeOnrcClient>;

/**
 * The browser sign-in, for a caller's own web layer. Nothing is remembered
 * here: `begin` hands back the pending login with the URL, the caller keeps
 * it (in a cookie it seals, a row, a cache) until the browser comes back, and
 * `complete` takes it back with the address the browser landed on.
 */
export const makeOnrcLogin = (options: OnrcLibraryOptions = {}) => {
  const { settings, now, fetchOption, client } = plumbing(options);
  const login = makeLogin({ config: settings, client, ...fetchOption });
  const deps = { login, now, random: (n: number) => randomBytes(n) };
  return {
    /**
     * Step one. `url` is the page the user opens in the browser where they are signed in to the
     * portal; `pending` is what `complete` needs back (it holds the PKCE verifier, so treat it as
     * a secret, and keep one per login in progress); `redirectUri` is where the browser lands;
     * `expiresAtEpoch` is when the begun login stops being accepted.
     */
    begin: (): { readonly url: string; readonly pending: PendingLogin; readonly redirectUri: string; readonly expiresAtEpoch: number } => startLogin(deps),
    /**
     * Step two: the whole address the browser landed on (`code=` and `state=` in it) and the
     * pending login `begin` returned. The state is checked before the code is spent. Returns the
     * new session, to be kept by the caller. A wrong state, a stale login, a code Keycloak
     * refuses: a tagged failure (`asAppError`).
     */
    complete: (pending: PendingLogin, redirectUrl: string): Promise<Session> => finishLogin(deps, pending, redirectUrl),
  } as const;
};

export type OnrcLogin = ReturnType<typeof makeOnrcLogin>;

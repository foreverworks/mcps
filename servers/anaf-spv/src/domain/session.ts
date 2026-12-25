import { compact } from "@foreverworks/mcp-kit";

import { CODE_LIFETIME_MS } from "./codes.js";
import { isoAt } from "./dates.js";

/**
 * What the server keeps between calls. Pure data.
 *
 * SPV (spv.anaf.ro) signs a person in through Keycloak and ANAF's own
 * sign-in pages (a user name and password, then a code ANAF e-mails), and
 * hands the client OpenID Connect tokens: an access token that lives five
 * minutes and a refresh token that lives fifteen and is replaced at every
 * refresh. The tokens ARE the session; the API needs nothing else. A session
 * ends when a refresh is refused (an idle timeout, a sign-out elsewhere), and
 * the first call that meets that is what proves it gone.
 */
export type Tokens = {
  readonly access: string;
  readonly refresh: string;
  readonly accessExpiresAtMs: number;
  readonly refreshExpiresAtMs: number;
};

export type Session = {
  /** Names this sign-in, so a refresh (which rotates the tokens) is told from a new sign-in. */
  readonly id: string;
  readonly tokens: Tokens;
  readonly username: string;
  readonly signedInAtMs: number;
  /** The last time SPV answered a call as signed in. */
  readonly lastOkAtMs: number;
};

/** A cookie as a browser keeps it: `hostOnly` when it came without a Domain attribute. */
export type Cookie = { readonly name: string; readonly value: string; readonly domain: string; readonly hostOnly: boolean; readonly path: string };

/** The sign-in crosses several hosts (Keycloak's, ANAF's sign-in pages), each with its own cookies. */
export type CookieJar = readonly Cookie[];

/** A form as the sign-in page renders it: where it posts, the fields it posts as they came, and the one a person types the code into. */
export type SignInForm = { readonly action: string; readonly fields: readonly (readonly [string, string])[]; readonly codeField?: string };

/**
 * A sign-in in progress: the cookies of the hosts it crossed, the form the
 * next step posts, and the PKCE verifier and `state` the authorization began
 * with, which the token exchange at its end needs.
 */
export type SignInState = {
  readonly jar: CookieJar;
  readonly form: SignInForm;
  readonly verifier: string;
  readonly state: string;
};

/**
 * A sign-in waiting for its code. Kept in the state dir so complete_login
 * can finish it from another call, or another process, within the code's
 * five minutes.
 */
export type PendingLogin = {
  readonly signIn: SignInState;
  readonly username: string;
  readonly startedAtMs: number;
};

/**
 * Whether two stored sessions come from the same sign-in: what a caller saw
 * die, against what is stored now. Not the tokens: a refresh replaces both
 * while the sign-in lives on.
 */
export const sameSignIn = (a: Session, b: Session): boolean => a.id === b.id;

/** How long before its expiry an access token is replaced, so no call starts on one about to lapse. */
export const REFRESH_MARGIN_MS = 30_000;

export const needsRefresh = (tokens: Tokens, nowMs: number): boolean => tokens.accessExpiresAtMs - REFRESH_MARGIN_MS <= nowMs;

export const pendingExpiresAtMs = (p: PendingLogin): number => p.startedAtMs + CODE_LIFETIME_MS;

export const isPendingLive = (p: PendingLogin, nowMs: number): boolean => nowMs < pendingExpiresAtMs(p);

export const sessionView = (s: Session, nowMs: number) =>
  compact({
    username: s.username,
    signed_in_at: isoAt(s.signedInAtMs),
    last_ok_at: isoAt(s.lastOkAtMs),
    idle_minutes: Math.max(0, Math.round((nowMs - s.lastOkAtMs) / 60_000)),
  });

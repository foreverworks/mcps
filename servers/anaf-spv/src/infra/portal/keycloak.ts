import type { HttpFailure, HttpRequest } from "@foreverworks/mcp-kit";

import { asAppError, drift, fail, sessionExpired } from "../../domain/errors.js";
import type { Tokens } from "../../domain/session.js";
import { failureOf, field, keysOf } from "./net.js";
import type { Settings } from "./settings.js";

/**
 * SPV's Keycloak, the OpenID Connect side of the sign-in: the code a
 * finished sign-in redirects with is exchanged for tokens, and the refresh
 * token for new ones (each refresh hands back a new refresh token too).
 */

/**
 * Tokens from a token answer. A refresh token without an expiry (an offline
 * token) is kept until SPV refuses it. Pure.
 */
export const tokensFrom = (answer: unknown, nowMs: number): Tokens => {
  const access = field(answer, "access_token");
  const refresh = field(answer, "refresh_token");
  const expiresIn = field(answer, "expires_in");
  const refreshIn = field(answer, "refresh_expires_in");
  if (typeof access !== "string" || typeof refresh !== "string" || typeof expiresIn !== "number") {
    return fail(drift(`SPV's token answer is not the one this server knows (it carries ${keysOf(answer)})`));
  }
  return {
    access,
    refresh,
    accessExpiresAtMs: nowMs + expiresIn * 1000,
    refreshExpiresAtMs: typeof refreshIn === "number" && refreshIn > 0 ? nowMs + refreshIn * 1000 : Number.MAX_SAFE_INTEGER,
  };
};

/** `http` fails as keycloakFailure does. */
export const makeKeycloak = (http: HttpRequest, settings: Settings, now: () => number) => {
  const token = async (form: Readonly<Record<string, string>>): Promise<Tokens> => {
    const s = await settings.get();
    const answer = await http<unknown>(`${s.issuer}/protocol/openid-connect/token`, { method: "POST", form: { client_id: s.clientId, ...form } });
    return tokensFrom(answer, now());
  };
  return {
    /** The code a sign-in ended with, for the session's tokens. */
    exchange: async (code: string, verifier: string): Promise<Tokens> => {
      const s = await settings.get();
      try {
        return await token({ grant_type: "authorization_code", code, redirect_uri: s.redirectUri, code_verifier: verifier });
      } catch (thrown) {
        if (asAppError(thrown)?.kind === "session_expired") return fail({ kind: "login_refused", step: "code", message: "SPV did not honour the code its sign-in ended with; sign in again" });
        throw thrown;
      }
    },
    refresh: (refreshToken: string): Promise<Tokens> => token({ grant_type: "refresh_token", refresh_token: refreshToken }),
    /** Sign out at SPV: the refresh token, and the session behind it, end. */
    logout: async (refreshToken: string): Promise<void> => {
      const s = await settings.get();
      await http<unknown>(`${s.issuer}/protocol/openid-connect/logout`, { method: "POST", form: { client_id: s.clientId, refresh_token: refreshToken }, as: "text" });
    },
  };
};

export type Keycloak = ReturnType<typeof makeKeycloak>;

/** A Keycloak failure: a refused grant (`invalid_grant`) is a session SPV ended; anything else is `api`. */
export const keycloakFailure = (failure: HttpFailure): never =>
  failure.kind === "rejected" && failure.status === 400 && failure.reason === "invalid_grant"
    ? fail(sessionExpired("SPV refused the refresh token: the session ended"))
    : failureOf("SPV's sign-in")(failure);

/** The OpenID error code of a failure's body, for the kit's `reasonOf`. */
export const oidcReason = (body: unknown): string | undefined => {
  const error = field(body, "error");
  return typeof error === "string" ? error : undefined;
};

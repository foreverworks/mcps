import type { SessionStore } from "../../app/ports.js";
import { fail, sessionExpired } from "../../domain/errors.js";
import { needsRefresh, type Session } from "../../domain/session.js";
import type { Keycloak } from "./keycloak.js";

/**
 * The stored session's access token for every call. One about to lapse is
 * refreshed first, under the store's lock: a refresh replaces the refresh
 * token too, so two refreshers at once would leave one holding a token SPV
 * has already replaced. Whoever takes the lock second finds the session
 * refreshed and uses it.
 */
export const makeTokenKeeper = (store: SessionStore, keycloak: Keycloak, now: () => number) => {
  const stored = async (): Promise<Session> => (await store.read()) ?? fail(sessionExpired("no session is stored"));

  const refreshed = async (force: boolean, seen: string | undefined): Promise<Session> => {
    const after = await store.update(async (current) => {
      if (current === undefined) return fail(sessionExpired("no session is stored"));
      // Another holder refreshed it meanwhile: use theirs.
      if (current.tokens.access !== seen && !needsRefresh(current.tokens, now())) return undefined;
      if (!force && !needsRefresh(current.tokens, now())) return undefined;
      if (current.tokens.refreshExpiresAtMs <= now()) return fail(sessionExpired("the refresh token lapsed: the session ended"));
      const tokens = await keycloak.refresh(current.tokens.refresh);
      return { ...current, tokens };
    });
    return after ?? fail(sessionExpired("no session is stored"));
  };

  return {
    /** The access token to call with, refreshed when it lapses within REFRESH_MARGIN_MS. */
    bearer: async (): Promise<string> => {
      const session = await stored();
      if (!needsRefresh(session.tokens, now())) return session.tokens.access;
      return (await refreshed(false, session.tokens.access)).tokens.access;
    },
    /** After a 401: a new access token, unless another holder already got one. */
    renew: async (): Promise<void> => {
      const session = await stored();
      await refreshed(true, session.tokens.access);
    },
    /** SPV answered as signed in: the session's last good call is now. */
    touch: async (): Promise<void> => {
      await store.update(async (current) => (current === undefined ? undefined : { ...current, lastOkAtMs: now() }));
    },
  };
};

export type TokenKeeper = ReturnType<typeof makeTokenKeeper>;

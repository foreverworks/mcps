import {
  epochNow,
  fileTokenStore,
  makeOAuthClient,
  makeTokenSource,
  mintedFrom,
  type OAuthFailure,
  type Sleep,
  type TokenSource,
  type TokenStore,
} from "@foreverworks/mcp-kit";

import { apiError, authError, fail } from "../domain/errors.js";
import type { AppConfig } from "./config.js";

/** What minting a token needs of an account: Oblio's client_id and client_secret, and where to ask. */
export type Credentials = Pick<AppConfig, "clientId" | "clientSecret" | "tokenUrl">;

/**
 * Oblio's access token: OAuth2 client credentials (https://www.oblio.eu/api,
 * Autorizare: client_id is the login email, client_secret the API secret), on
 * the kit's grant client and token source. The server keeps it in memory, then
 * in the state dir's `access_token.json` (atomic, 0600, locked across
 * processes), then ONE mint for everyone waiting; a library client keeps it in
 * memory only. A token lives an hour.
 */

/** Refused credentials need a human; an unwell or unreachable endpoint does not. */
const asGrantFailure = (failure: OAuthFailure): never => {
  if (failure.kind === "unreachable") return fail(apiError(0, `Oblio's token endpoint: ${failure.message}`));
  if (failure.status === 429 || failure.status >= 500)
    return fail(apiError(failure.status, `Oblio's token endpoint is unwell (HTTP ${failure.status}): ${failure.description}`));
  return fail(authError(`Oblio refused the credentials (${failure.error}): ${failure.description}`));
};

export type TokenOptions = {
  /** Epoch seconds. */
  readonly nowEpoch?: () => number;
  readonly sleep?: Sleep;
  /** The transport for the token request; the kit's default, the global `fetch`, otherwise. */
  readonly fetch?: typeof fetch;
};

/**
 * A token source for one account, over whichever store the caller picks: the
 * server's is a file, a library client's is memory. The credentials are read
 * when a token is minted, never earlier.
 */
export const makeOblioTokenSource = (
  credentials: () => Promise<Credentials>,
  store: TokenStore,
  { nowEpoch = epochNow, sleep, fetch: transport }: TokenOptions = {},
): TokenSource =>
  makeTokenSource({
    store,
    nowEpoch,
    mint: async () => {
      const c = await credentials();
      const client = makeOAuthClient({
        tokenUri: c.tokenUrl,
        clientId: c.clientId,
        clientSecret: c.clientSecret,
        fail: asGrantFailure,
        ...(sleep === undefined ? {} : { sleep }),
        ...(transport === undefined ? {} : { fetch: transport }),
      });
      return mintedFrom(await client.clientCredentials(), nowEpoch());
    },
  });

/** The server's token source: kept in the state directory, shared by every process that reads it. */
export const makeOblioTokens = (config: () => Promise<AppConfig>, stateDir: string, options: TokenOptions = {}): TokenSource =>
  makeOblioTokenSource(config, fileTokenStore(stateDir), options);

/**
 * enable-banking as a library: the same Enable Banking adapter the server runs,
 * with the application and the consent handed in by the caller instead of read
 * from app.json and sessions.json.
 *
 * This is a second composition root (the first is composition.ts). It builds
 * nothing from the environment, touches no file and starts no timer, so one
 * process can hold any number of clients, each for its own application. What
 * the server keeps in files is the caller's here:
 *
 * - the private key arrives as PEM text, not as a path;
 * - a consent is a session id the caller stores (seal it); nothing here
 *   remembers one between calls;
 * - the redirect address is given per authorization, so a caller that serves
 *   several addresses picks the one the person came from.
 *
 * Every read of an account (transactions, balances, details) is one of the
 * bank's daily reads without the account holder (PSD2 allows four per account
 * per day): the client reads once per call and caches nothing. Amounts stay
 * decimal strings; `transaction` maps a row with its sign, never through a float.
 *
 * Nothing here is reached by the MCP server; its tools keep their own wiring.
 */
import { createPrivateKey, type KeyObject } from "node:crypto";

import { epochNow, type HttpOptions } from "@foreverworks/mcp-kit";

import type { Clock } from "./app/ports.js";
import { accountSummary, type AccountSummary } from "./domain/accounts.js";
import { authError, fail, required } from "./domain/errors.js";
import type {
  PsuType,
  RawAccount,
  RawApplication,
  RawAspsp,
  RawAuthorizedSession,
  RawBalance,
  RawSession,
  RawTransaction,
} from "./domain/schema.js";
import { makeBankApi } from "./infra/bankApi.js";
import { API_BASE } from "./infra/config.js";
import { makeRequest } from "./infra/http.js";
import { signJwt } from "./infra/jwt.js";

export type { Clock } from "./app/ports.js";
export { accountSummary, ibanOf, type AccountSummary } from "./domain/accounts.js";
export { authorizationCode } from "./domain/callback.js";
export { asAppError, consentGone, remedyFor, type AppError } from "./domain/errors.js";
export {
  amountText,
  counterparty,
  directionOf,
  parseAmountText,
  remittanceText,
  transaction,
  type Amount,
  type Direction,
  type Transaction,
} from "./domain/transactions.js";
export type {
  PsuType,
  RawAccount,
  RawApplication,
  RawAspsp,
  RawAuthorizedSession,
  RawBalance,
  RawSession,
  RawTransaction,
} from "./domain/schema.js";
export { API_BASE } from "./infra/config.js";

/** An application registered with Enable Banking: what app.json holds for the server. */
export type EnableBankingApp = {
  readonly applicationId: string;
  /** The application's RS256 private key, as PEM text. */
  readonly privateKey: string;
  /** Enable Banking's API by default; a test or a proxy names its own. */
  readonly apiBase?: string | undefined;
};

export type ClientOptions = {
  readonly http?: HttpOptions;
  /**
   * How many times one request is tried: four by default, retrying a 5xx, a
   * 429 or a network failure with the kit's backoff. A caller that meters the
   * bank's daily reads itself sets 1, so every request is at most one read and
   * its own retry, inside its own quota, absorbs the failure instead.
   */
  readonly attempts?: number;
  /** Seconds since the epoch; a test hands in its own. */
  readonly now?: Clock;
};

export type AuthorizationRequest = {
  /** The bank as Enable Banking names it (`listBanks`), and its country. */
  readonly aspspName: string;
  readonly aspspCountry: string;
  readonly psuType: PsuType;
  /** When the consent ends, an RFC 3339 instant; at most the bank's `maximum_consent_validity` from now. */
  readonly validUntil: string;
  /** The caller's own unguessable value, sent back on the redirect. */
  readonly state: string;
  /** Where the bank sends the browser back; one of the redirect URLs registered for the application. */
  readonly redirectUrl: string;
};

export type StartedAuthorization = {
  /** The page the account holder opens to approve the consent at their bank. */
  readonly url: string;
  readonly authorizationId: string;
};

/** A consent, once the account holder approved it: what a caller keeps to read the accounts later. */
export type Consent = {
  readonly sessionId: string;
  readonly aspsp: { readonly name: string; readonly country: string };
  readonly psuType: string;
  /** When the bank stops answering for it, as Enable Banking reported it. */
  readonly validUntil: string;
  /** The accounts the holder ticked, each with the uid the reads take (it changes with every consent). */
  readonly accounts: readonly (AccountSummary & { readonly uid: string })[];
};

export type TransactionQuery = {
  readonly accountUid: string;
  /** Booking dates, `YYYY-MM-DD`, both inclusive. */
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  /** `BOOK` for booked rows only, `PDNG` for pending; every row when absent. */
  readonly status?: string | undefined;
};

const keyOf = (pem: string): KeyObject => {
  try {
    return createPrivateKey(pem);
  } catch (cause) {
    return fail(authError(`the private key is not a usable RS256 key: ${String(cause)}`));
  }
};

/** The consent as a caller keeps it, from the code exchange's answer. */
export const consentOf = (raw: RawAuthorizedSession): Consent => ({
  sessionId: required(raw.session_id, "session_id"),
  aspsp: { name: raw.aspsp.name, country: raw.aspsp.country },
  psuType: String(raw.psu_type),
  validUntil: raw.access.valid_until,
  accounts: (raw.accounts ?? []).flatMap((a) => {
    const summary = accountSummary(a);
    return summary.uid === undefined ? [] : [{ ...summary, uid: summary.uid }];
  }),
});

/**
 * A client for one application. Each request is signed with a JWT minted for
 * it (they live five minutes); the key is parsed once, here, and a key that is
 * not usable fails on the first call, naming why.
 */
export const makeEnableBankingClient = (app: EnableBankingApp, options: ClientOptions = {}) => {
  const now = options.now ?? epochNow;
  let key: KeyObject | undefined;
  const sign = async (): Promise<string> => {
    key ??= keyOf(app.privateKey);
    return signJwt(key, app.applicationId, now());
  };
  const request = makeRequest(sign, async () => app.apiBase ?? API_BASE, { ...options.http, attempts: options.attempts });
  // The redirect is per authorization; every other call ignores it.
  const api = (redirectUrl = "") => makeBankApi(request, async () => redirectUrl);
  const bank = api();

  return {
    /** The application as Enable Banking knows it: the cheapest call that proves the key is accepted. */
    application: (): Promise<RawApplication> => bank.application(),
    /** The banks reachable in a country (ISO 3166 alpha-2), with each one's longest consent. */
    listBanks: (country?: string): Promise<readonly RawAspsp[]> => bank.listAspsps(country),
    /** Step one: the page the account holder opens at their bank. */
    startAuthorization: async (r: AuthorizationRequest): Promise<StartedAuthorization> => {
      const started = await api(r.redirectUrl).startAuth(r);
      return { url: started.url, authorizationId: started.authorization_id };
    },
    /** Step two: the code from the redirect, once. A code is single-use and short-lived. */
    authorizeSession: async (code: string): Promise<Consent> => consentOf(await bank.authorizeSession(code)),
    /** The consent as Enable Banking sees it now (its status, its accounts' uids); no read at the bank. */
    session: (sessionId: string): Promise<RawSession> => bank.getSession(sessionId),
    /** An account's transactions, every page; one of the bank's daily reads of that account. */
    transactions: (query: TransactionQuery): Promise<readonly RawTransaction[]> => bank.getTransactions(query),
    /** An account's balances; one of the bank's daily reads of that account. */
    balances: (accountUid: string): Promise<readonly RawBalance[]> => bank.getBalances(accountUid),
    /** An account as its bank describes it now; one of the bank's daily reads of that account. */
    accountDetails: (accountUid: string): Promise<RawAccount> => bank.accountDetails(accountUid),
    /** Ends the consent at Enable Banking and at the bank. */
    deleteSession: (sessionId: string): Promise<void> => bank.deleteSession(sessionId),
  };
};

export type EnableBankingClient = ReturnType<typeof makeEnableBankingClient>;

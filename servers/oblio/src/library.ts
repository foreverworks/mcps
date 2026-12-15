/**
 * Oblio as a library: the same client the server's tools use, for an app that
 * keeps many companies' Oblio credentials and calls the API itself.
 *
 * This is a second composition root (the first is composition.ts). It reads no
 * environment, no file and no state directory, and starts no timer: every
 * client is built from the credentials the caller hands it, keeps its access
 * token in memory only, and has its own throttles (Oblio counts requests per
 * account), so two clients never share a token or a request budget. Nothing
 * here is reached by the MCP server; the server's tools keep their own wiring.
 */
import { memoryTokenStore, withoutTrailingSlashes } from "@foreverworks/mcp-kit";

import type { OblioPort } from "./app/ports.js";
import { fail, inputError } from "./domain/errors.js";
import { makeOblioTokenSource, type TokenOptions } from "./infra/auth.js";
import { API_BASE } from "./infra/config.js";
import { makeOblioHttp, type OblioHttpOptions } from "./infra/http.js";
import { makeOblioApi } from "./infra/oblioApi.js";

export type {
  ClientQuery,
  InvoiceListQuery,
  OblioPort,
  ProductQuery,
  RefQuery,
  Scoped,
} from "./app/ports.js";
export { asAppError, type AppError } from "./domain/errors.js";
export type {
  Collect,
  CollectType,
  DocumentDraft,
  DocumentRef,
  FromProformaDraft,
  InvoiceDraft,
  Party,
  ProductLine,
  ProformaDraft,
} from "./domain/document.js";
export type { ReversalPlan } from "./domain/reversal.js";
export type { InvoiceFilter, InvoiceStatus, ListOrder } from "./domain/invoiceList.js";
export type { Client, Company, DocumentView, Issued, ListedInvoice, Product, Series, VatRate } from "./domain/models.js";
export { API_BASE } from "./infra/config.js";

/** One Oblio account: the login email (Oblio's client_id) and the API secret from Settings, Account Data. */
export type OblioCredentials = {
  readonly clientId: string;
  readonly clientSecret: string;
};

export type OblioOptions = {
  /** Oblio's API root, without a trailing slash. Defaults to Oblio's own; a test points it at a mock. */
  readonly apiBase?: string;
  /** Where tokens are asked for. Defaults to `<apiBase>/authorize/token`. */
  readonly tokenUrl?: string;
  /** The transport for every request, token requests included. Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Epoch seconds; a test hands in its own to expire a token. */
  readonly nowEpoch?: TokenOptions["nowEpoch"];
  /** Waits between attempts, in the HTTP client and the token request. A test passes one that returns at once. */
  readonly sleep?: TokenOptions["sleep"];
  /** What the request throttles pace by. A test passes a clock whose sleeps move its time on. */
  readonly clock?: OblioHttpOptions["clock"];
};

const nonEmpty = (what: string, value: string): string => {
  const trimmed = value.trim();
  return trimmed === "" ? fail(inputError(`${what} is empty`)) : trimmed;
};

/**
 * A client for one Oblio account. It answers the port the server's tools sit
 * on: every call names the company it acts for by `cif`, so one client reads
 * any company its account reaches. Nothing is requested until the first call,
 * and that call mints the account's token; a refused credential is an `auth`
 * error (`asAppError(thrown)?.kind`) on that call.
 *
 * The port includes the calls that issue, cancel and delete documents. They
 * make real fiscal documents and are never repeated after a failure that left
 * the outcome unknown (`api` error, reason `outcome_unknown`): look the
 * document up before trying again.
 */
export const makeOblio = (credentials: OblioCredentials, options: OblioOptions = {}): OblioPort => {
  const clientId = nonEmpty("clientId", credentials.clientId);
  const clientSecret = nonEmpty("clientSecret", credentials.clientSecret);
  const apiBase = withoutTrailingSlashes(options.apiBase ?? API_BASE);
  const tokenUrl = options.tokenUrl ?? `${apiBase}/authorize/token`;
  const { fetch: transport, nowEpoch, sleep, clock } = options;

  const tokens = makeOblioTokenSource(async () => ({ clientId, clientSecret, tokenUrl }), memoryTokenStore(), {
    ...(nowEpoch === undefined ? {} : { nowEpoch }),
    ...(sleep === undefined ? {} : { sleep }),
    ...(transport === undefined ? {} : { fetch: transport }),
  });
  const http = makeOblioHttp(tokens, {
    ...(sleep === undefined ? {} : { sleep }),
    ...(clock === undefined ? {} : { clock }),
    ...(transport === undefined ? {} : { fetch: transport }),
  });
  return makeOblioApi(http, async () => apiBase);
};

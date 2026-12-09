/**
 * anaf-efactura as a library: the same use cases and the same ANAF adapter the
 * server runs, with the grant handed in by the caller on every client instead
 * of read from app.json and tokens.json.
 *
 * This is a second composition root (the first is composition.ts). It names
 * ports and adapters, builds nothing from the environment, touches no file and
 * starts no timer, so one process can hold any number of clients, each with its
 * own grant. What the server keeps in files is the caller's here:
 *
 * - the token pair is the caller's to store (seal it, rotate it): `refreshGrant`
 *   mints the next pair and hands it back, and `makeEfacturaClient` only needs a
 *   function that yields the current access token;
 * - there is no upload ledger and no outbox, so the client offers reads only.
 *   Filing stays a decision of the caller: `anaf` is the whole ANAF port, filing
 *   calls included, for a caller that has its own approval step and its own
 *   record of what was sent.
 *
 * Nothing here is reached by the MCP server; the server's tools keep their own
 * wiring.
 */
import { type BearerTokens, epochNow, type HttpOptions } from "@foreverworks/mcp-kit";
import { ZodError } from "zod";

import type { AnafPort, Clock, Deps } from "./app/ports.js";
import { composeInvoice } from "./app/usecases/build.js";
import { archiveContents, checkedArchive, fetchArchive } from "./app/usecases/archive.js";
import { lookupCompanies } from "./app/usecases/companies.js";
import { listEtransport } from "./app/usecases/etransport.js";
import { listInvoices, listInvoicesWindow } from "./app/usecases/invoices.js";
import { transportStatusOf } from "./app/usecases/transports.js";
import { uploadStatus } from "./app/usecases/uploads.js";
import { asAppError, authError, configError, fail, inputError } from "./domain/errors.js";
import { parseMessageId } from "./domain/ids.js";
import { bundleFrom, isRefreshExpired, type TokenBundle } from "./domain/tokens.js";
import { type BuildInvoiceInput, parseBuildArgs, toDraft } from "./mcp/buildArgs.js";
import { ANAF, type AppConfig, type Endpoints } from "./infra/config.js";
import { makeAnafApi } from "./infra/anafApi.js";
import { authorizeUrl, fromRedirect } from "./infra/authorization.js";
import { makePublicRequest, makeRequest } from "./infra/http.js";
import { anafOAuthClient, mintedOf } from "./infra/oauthClient.js";
import { makeSealCheck } from "./infra/seal.js";
import { SEAL_ORGANIZATION_IDENTIFIER, sealAnchors } from "./infra/sealTrust.js";
import { readDeclarationXml, readInvoiceXml, viewInvoiceXml } from "./infra/xml.js";
import { readZip } from "./infra/zip.js";

export type { AnafPort, Clock } from "./app/ports.js";
export { asAppError, type AppError } from "./domain/errors.js";
export { describeBundle, isAccessExpired, isRefreshExpired, needsRefresh, type TokenBundle } from "./domain/tokens.js";
export { normaliseCif } from "./domain/cif.js";
export { ANAF, type Endpoints } from "./infra/config.js";
export { fromRedirect } from "./infra/authorization.js";
export type { InvoiceView, InvoiceViewReading, LineView, PartyView, VatBreakdown } from "./domain/invoiceView.js";

/**
 * Reads a UBL invoice or credit note (the XML text of an e-Factura document) as
 * plain JSON: parties, lines, VAT breakdown, totals and payment terms, every
 * value exactly as the document writes it. It answers `{ kind: "view", view }`,
 * or `{ kind: "unreadable", why }` for CII, a document that is not an invoice
 * or one that carries a DOCTYPE. It reads and does not check: ANAF's validation
 * is a separate call. The same reading the `parse_invoice` tool returns.
 */
export { viewInvoiceXml } from "./infra/xml.js";

export type { BuildInvoiceInput } from "./mcp/buildArgs.js";
export type { InvoiceFacts } from "./domain/invoiceXml.js";

/** What `buildInvoice` answers. */
export type BuiltInvoice = {
  /** The CIUS-RO UBL invoice, as text. */
  readonly xml: string;
  /** The size of `xml` in UTF-8 bytes. */
  readonly bytes: number;
  /** SHA-256, in hex, of the UTF-8 bytes of `xml`: write them as they are and the file hashes to this. */
  readonly sha256: string;
  /** The invoice read back from the XML by the reader ANAF's upload step uses: what a filing will say the file is. */
  readonly invoice: ReturnType<typeof composeInvoice>["answer"]["invoice"];
  /** Present (true) when the buyer is outside Romania: pass it when filing, or ANAF looks for a Romanian CUI. */
  readonly extern?: true;
  /** What the invoice adds up to, every amount exact decimal text. */
  readonly totals: ReturnType<typeof composeInvoice>["answer"]["totals"];
};

/**
 * Writes a CIUS-RO invoice (UBL 2.1, the format e-Factura takes) from plain
 * fields, in process: no server, no ANAF account, no grant, no file touched,
 * nothing sent. It is the builder behind the `build_invoice` tool, so a file
 * written here and one written by the server are the same bytes.
 *
 * The fields are the tool's own (snake_case, amounts as decimal strings, never
 * numbers). Anything the invoice would be refused for is named at once in a
 * thrown input error (`asAppError` reads it); a built invoice has passed the
 * checks that can be made offline (control digits of CIFs and IBANs, VAT rules
 * per category, CIUS-RO lengths, EN 16931 totals). ANAF's own validator stays
 * the authority: send the XML to `validate_invoice` or ANAF's validation
 * service before filing.
 */
export const buildInvoice = (input: BuildInvoiceInput): BuiltInvoice => {
  const parsed = buildArgsOf(input);
  const { xml, answer } = composeInvoice(readInvoiceXml, toDraft(parsed));
  return { xml, ...answer };
};

const buildArgsOf = (input: BuildInvoiceInput) => {
  try {
    return parseBuildArgs(input);
  } catch (thrown) {
    if (thrown instanceof ZodError) {
      const why = thrown.issues.map((i) => `${i.path.join(".") || "the invoice"}: ${i.message}`).join("; ");
      return fail(inputError(`the invoice was not built: ${why}`));
    }
    throw thrown;
  }
};

/** The OAuth app registered with ANAF: what app.json holds for the server. */
export type EfacturaApp = {
  readonly clientId: string;
  readonly clientSecret: string;
  /** Overrides by name, for a sandbox or a path change; ANAF's own addresses otherwise. */
  readonly endpoints?: Partial<Endpoints> | undefined;
};

const configOf = (app: EfacturaApp): AppConfig => ({
  appName: "anaf-efactura",
  clientId: app.clientId,
  clientSecret: app.clientSecret,
  redirectUris: [],
  endpoints: { ...ANAF, ...app.endpoints },
});

export type GrantOptions = {
  readonly app: EfacturaApp;
  readonly http?: HttpOptions;
  /** Seconds since the epoch; a test hands in its own. */
  readonly now?: Clock;
};

/**
 * The page the certificate holder opens to grant the app access (step one of
 * the authorization-code flow). The caller keeps `state` and checks it when the
 * browser comes back.
 */
export const authorizationUrl = (app: EfacturaApp, redirectUri: string, state: string): string => authorizeUrl(configOf(app), redirectUri, state);

/**
 * Step two: the address the browser landed on (or just its query string) to the
 * first token pair. ANAF's code is single use and dies in 60 seconds, so this
 * makes one attempt. The caller has already checked `state` against what it kept
 * (`fromRedirect` reads both out of the address).
 */
export const exchangeAuthorization = async (options: GrantOptions & { readonly redirectUri: string; readonly address: string }): Promise<TokenBundle> => {
  const { code } = fromRedirect(options.address);
  if (code === undefined) return fail(authError("no_code", "the address carries no code"));
  const now = options.now ?? epochNow;
  const granted = await anafOAuthClient(configOf(options.app), options.http).authorizationCode(code, options.redirectUri);
  return bundleFrom(mintedOf(granted), now());
};

/**
 * The next token pair. ANAF rotates the refresh token on every refresh, so the
 * caller must store the returned bundle in place of the old one before it uses
 * it for anything else, and must not run two refreshes of the same grant at
 * once (the server serialises them with a file lock; here the lock is the
 * caller's). A refresh token past its expiry is refused without a call.
 */
export const refreshGrant = async (options: GrantOptions & { readonly bundle: TokenBundle }): Promise<TokenBundle> => {
  const now = options.now ?? epochNow;
  const { bundle } = options;
  if (isRefreshExpired(bundle, now())) return fail(authError("refresh_expired", "the refresh token is past its expiry; the certificate holder must authorize again"));
  const granted = await anafOAuthClient(configOf(options.app), options.http).refresh(bundle.refreshToken);
  return bundleFrom(mintedOf(granted), now(), bundle);
};

/** The one thing a library call cannot do: what the server keeps on disk. */
const unavailable =
  (what: string) =>
  (): never =>
    fail(configError(`${what} is not available from the library`));

export type ClientOptions = {
  /** The grant for this client: the current access token, and a way to renew it after ANAF refuses one early. */
  readonly tokens: BearerTokens;
  /** Overrides by name; ANAF's own addresses otherwise. */
  readonly endpoints?: Partial<Endpoints> | undefined;
  readonly http?: HttpOptions;
  readonly now?: Clock;
};

const depsOf = (anaf: AnafPort, now: Clock): Deps => {
  return {
    anaf,
    tokens: { read: unavailable("a stored grant"), rotate: unavailable("a stored grant"), replace: unavailable("a stored grant") },
    authorization: {
      redirectUris: unavailable("app.json"),
      authorizeUrl: unavailable("app.json"),
      exchangeCode: unavailable("app.json"),
      fromRedirect,
      newState: unavailable("a pending authorization"),
      pending: { read: unavailable("a pending authorization"), write: unavailable("a pending authorization"), clear: unavailable("a pending authorization") },
    },
    files: {
      handInline: unavailable("an outbox"),
      writeFile: unavailable("an outbox"),
      readFile: unavailable("an outbox"),
      readInput: unavailable("an inbox") as never,
    },
    uploads: { find: unavailable("the upload ledger"), reserve: unavailable("the upload ledger"), record: unavailable("the upload ledger") },
    paths: { config: undefined, tokens: "", stateDir: "", downloadsDir: "" },
    mode: { grantless: false, outbox: false },
    identity: async () => ({ appName: "anaf-efactura", clientIdLast4: "" }),
    readInvoice: readInvoiceXml,
    viewInvoice: viewInvoiceXml,
    readDeclaration: readDeclarationXml,
    unzip: readZip,
    checkSeal: makeSealCheck({ anchors: sealAnchors(), organizationIdentifier: SEAL_ORGANIZATION_IDENTIFIER }),
    now,
  };
};

/**
 * A client for one grant. Every read takes the company's CIF (with or without
 * the `RO` prefix; the check digit is verified) and `test`, which selects
 * ANAF's test environment: pass false for production.
 *
 * Answers are the server's own: the same plain data its tools return, so a
 * consumer and the MCP tool never disagree about what a message is.
 */
export const makeEfacturaClient = (options: ClientOptions) => {
  const now = options.now ?? epochNow;
  const endpoints: Endpoints = { ...ANAF, ...options.endpoints };
  const anaf = makeAnafApi(async () => endpoints, makeRequest(options.tokens, options.http), makePublicRequest(options.http));
  const deps = depsOf(anaf, now);

  return {
    /** The whole ANAF port, filing calls included. Nothing in this client calls them; a caller that files owns the approval and the record. */
    anaf,
    /** e-Factura messages of the last `days` days (1 to 60). */
    listMessages: (args: { readonly cif: string; readonly days: number; readonly test: boolean }) =>
      listInvoices(deps, { cif: args.cif, zile: args.days, test: args.test }),
    /** One page of messages in an inclusive window of at most 60 days, optionally filtered (`E` errors, `T` sent, `P` received, `R` awaiting a response). */
    listMessagesWindow: (args: {
      readonly cif: string;
      readonly startDate: string;
      readonly endDate: string;
      readonly page: number;
      readonly filter?: string | undefined;
      readonly test: boolean;
    }) =>
      listInvoicesWindow(deps, {
        cif: args.cif,
        startDate: args.startDate,
        endDate: args.endDate,
        page: args.page,
        filtru: args.filter ?? "",
        test: args.test,
      }),
    /**
     * One message's signed archive, checked to be an archive: its bytes, the
     * files inside (the invoice XML and ANAF's seal on it), hashes and the seal's
     * verdict. The caller stores the bytes.
     */
    downloadMessage: async (args: { readonly messageId: string; readonly test: boolean }) => {
      const messageId = parseMessageId(args.messageId);
      const bytes = await fetchArchive(deps, messageId, args.test);
      const checked = checkedArchive(deps, `for message ${messageId}`, bytes);
      const { invoice, seal } = archiveContents(deps, `for message ${messageId}`, bytes);
      return { messageId, archive: bytes, invoiceXml: invoice, sealXml: seal, ...checked };
    },
    /** The state of an upload by its id. */
    uploadStatus: (args: { readonly uploadId: string; readonly test: boolean }) => uploadStatus(deps, { idIncarcare: args.uploadId, test: args.test }),
    /** e-Transport declarations of the last `days` days (1 to 60). */
    listTransports: (args: { readonly cif: string; readonly days: number; readonly test: boolean }) =>
      listEtransport(deps, { cif: args.cif, zile: args.days, test: args.test }),
    /** The state of an e-Transport declaration by its upload id. */
    transportStatus: (args: { readonly uploadId: string; readonly test: boolean }) => transportStatusOf(deps, { idIncarcare: args.uploadId, test: args.test }),
    /** Companies in ANAF's VAT registry on a day (YYYY-MM-DD; today when empty). Needs no grant. */
    lookupCompanies: (args: { readonly cifs: readonly string[]; readonly date?: string | undefined }) =>
      lookupCompanies(deps, { cifs: args.cifs, date: args.date ?? "" }),
    /**
     * Whether this grant answers for `cif`: one cheap listing (the last day,
     * production unless `test`). ANAF has no call that lists the CIFs a grant
     * reaches, so a caller proposes candidates (a taxpayer it already knows) and
     * asks. `ok: false` carries ANAF's refusal as the server's tagged error.
     */
    answersFor: async (args: { readonly cif: string; readonly test?: boolean }) =>
      listInvoices(deps, { cif: args.cif, zile: 1, test: args.test ?? false }).then(
        () => ({ ok: true as const }),
        (thrown: unknown) => {
          const error = asAppError(thrown);
          if (error === undefined) throw thrown;
          return { ok: false as const, error };
        },
      ),
  };
};

export type EfacturaClient = ReturnType<typeof makeEfacturaClient>;

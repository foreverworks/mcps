import { randomBytes } from "node:crypto";

import { newState, parseRedirect, pkceFrom } from "@foreverworks/mcp-kit";

import type { CodeOutcome, LoginPort, PasswordOutcome } from "../../app/ports.js";
import { drift, fail } from "../../domain/errors.js";
import type { Cookie, CookieJar, SignInForm, SignInState } from "../../domain/session.js";
import { attribute, decodeEntities, tags, visibleText } from "../html.js";
import type { Keycloak } from "./keycloak.js";
import type { Settings } from "./settings.js";

/**
 * SPV's sign-in, as its web app does it: an authorization at its Keycloak
 * (PKCE, `kc_idp_hint=oidc`), which hands the person to ANAF's own sign-in
 * pages (auth.anaf.ro): a form for the user name and password, then one for
 * the code ANAF e-mails. A sign-in that succeeds redirects back to the app
 * with a code, which is exchanged for the session's tokens. No JavaScript:
 * the pages are forms, posted here as a browser posts them.
 */

// ---- cookies, per host -------------------------------------------------------------------------------

const domainMatches = (host: string, cookie: Cookie): boolean => (cookie.hostOnly ? host === cookie.domain : host === cookie.domain || host.endsWith(`.${cookie.domain}`));

const pathMatches = (path: string, cookie: Cookie): boolean => path === cookie.path || path.startsWith(cookie.path.endsWith("/") ? cookie.path : `${cookie.path}/`);

/** The Cookie header for `url`. Pure. */
export const cookieHeader = (jar: CookieJar, url: URL): string =>
  jar
    .filter((c) => domainMatches(url.hostname, c) && pathMatches(url.pathname, c))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");

/** The jar after the Set-Cookie headers `url` answered with: a cookie stored, replaced or deleted. Pure. */
export const absorb = (jar: CookieJar, headers: readonly string[], url: URL, nowMs: number): CookieJar =>
  headers.reduce<CookieJar>((cookies, header) => {
    const [pair = "", ...attributes] = header.split(";");
    const eq = pair.indexOf("=");
    if (eq <= 0) return cookies;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const attr = (key: string) => attributes.map((a) => a.trim()).find((a) => a.toLowerCase().startsWith(`${key}=`))?.slice(key.length + 1);
    const domainAttr = attr("domain")?.replace(/^\./, "").toLowerCase();
    // A cookie for another site is refused, as a browser refuses it.
    if (domainAttr !== undefined && url.hostname !== domainAttr && !url.hostname.endsWith(`.${domainAttr}`)) return cookies;
    const cookie: Cookie = { name, value, domain: domainAttr ?? url.hostname, hostOnly: domainAttr === undefined, path: attr("path") ?? "/" };
    const others = cookies.filter((c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
    const expires = attr("expires");
    const gone = value === "" || attr("max-age") === "0" || (expires !== undefined && Date.parse(expires) < nowMs);
    return gone ? others : [...others, cookie];
  }, jar);

// ---- ANAF's sign-in pages ----------------------------------------------------------------------------

/** A form on a page: where it posts (absolute), what it posts as it came, and the fields a person fills in. */
export type PageForm = SignInForm & { readonly visible: readonly string[] };

const FORM = /<form\b[^>]*>[\s\S]*?<\/form>/gi;

/** The forms of a page, each with its inputs as the page renders them. Pure. */
export const formsIn = (html: string, pageUrl: URL): readonly PageForm[] =>
  [...html.matchAll(FORM)].map((m) => {
    const markup = m[0];
    const open = /^<form\b[^>]*>/i.exec(markup)?.[0] ?? "";
    const inputs = tags(markup, "input").map((tag) => ({ name: attribute(tag, "name"), value: attribute(tag, "value") ?? "", type: (attribute(tag, "type") ?? "text").toLowerCase() }));
    const named = inputs.filter((i): i is { name: string; value: string; type: string } => i.name !== undefined && i.name !== "");
    return {
      action: new URL(attribute(open, "action") ?? "", pageUrl).toString(),
      fields: named.filter((i) => !["submit", "button", "image", "reset"].includes(i.type)).map((i) => [i.name, i.value] as const),
      visible: named.filter((i) => !["hidden", "submit", "button", "image", "reset"].includes(i.type)).map((i) => i.name),
    };
  });

const valueOf = (form: SignInForm, name: string): string | undefined => form.fields.find(([n]) => n === name)?.[1];

/** The user name and password form. */
export const passwordFormIn = (forms: readonly PageForm[]): PageForm | undefined => forms.find((f) => f.visible.includes("password"));

/** The code form: the one that verifies a code (`operation=verify`), not the one that has ANAF send another (`operation=generate`). */
export const codeFormIn = (forms: readonly PageForm[]): PageForm | undefined =>
  forms.find((f) => f.visible.includes("otp.user.otp")) ?? forms.find((f) => valueOf(f, "operation") === "verify" && f.visible.length > 0 && !f.visible.includes("password"));

/** The field the code goes in. */
export const codeFieldOf = (form: PageForm): string => (form.visible.includes("otp.user.otp") ? "otp.user.otp" : (form.visible[0] ?? "otp.user.otp"));

/**
 * What a page that showed a form again says about why: the text of the
 * elements it marks as an error or an alert, else its visible text. Pure.
 */
export const refusalIn = (html: string): string => {
  const marked = [...html.matchAll(/<(div|p|span|li)\b[^>]*(?:class="[^"]*(?:error|alert|warning|message)[^"]*"|role="alert")[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map((m) => visibleText(m[2] ?? ""))
    .filter((t) => t !== "");
  const said = (marked.length > 0 ? marked.join(" ") : visibleText(html)).slice(0, 300);
  return said === "" ? "ANAF's sign-in page showed the form again with no message" : decodeEntities(said);
};

// ---- the browser -------------------------------------------------------------------------------------

type Visit = { readonly kind: "page"; readonly url: URL; readonly status: number; readonly html: string; readonly jar: CookieJar } | { readonly kind: "back"; readonly url: string; readonly jar: CookieJar };

const MAX_HOPS = 15;

/** The registrable part of a host (`anaf.ro` of `spv.anaf.ro`): the sign-in never leaves it. */
const siteOf = (host: string): string => host.split(".").slice(-2).join(".");

export type SignInOptions = {
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly timeoutMs?: number;
  readonly random?: (bytes: number) => Uint8Array;
};

const bare = (path: string): string => path.replace(/\/+$/, "");

/** The app's own address, where a finished sign-in lands with its code. */
const isHome = (url: URL, home: string): boolean => {
  const h = new URL(home);
  return url.origin === h.origin && bare(url.pathname) === bare(h.pathname);
};

/**
 * Load `url` with the jar, following redirects as a browser does (a POST
 * answered with a redirect goes on as a GET), and stop at the app's own
 * address (`back`) without loading it: that address carries the code.
 */
const visitWith =
  (options: SignInOptions, home: string, site: string) =>
  async (jar: CookieJar, start: string, post?: URLSearchParams): Promise<Visit> => {
    let cookies = jar;
    let url = new URL(start);
    let body = post;
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      if (siteOf(url.hostname) !== site) fail(drift(`SPV's sign-in went to another site (${url.host})`));
      if (url.protocol !== "https:") fail(drift(`SPV's sign-in pointed at ${url.protocol}//${url.host}, not https; nothing was sent there`));
      const response = await options.fetch(url, {
        method: body === undefined ? "GET" : "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
        headers: {
          "user-agent": "Mozilla/5.0 (X11; Linux x86_64) mcp-anaf-spv",
          "accept-language": "ro-RO,ro;q=0.9,en;q=0.5",
          ...(body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }),
          cookie: cookieHeader(cookies, url),
        },
        ...(body === undefined ? {} : { body }),
      });
      cookies = absorb(cookies, response.headers.getSetCookie(), url, options.now());
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await response.arrayBuffer().catch(() => undefined);
        const next = new URL(location, url);
        if (isHome(next, home)) return { kind: "back", url: next.toString(), jar: cookies };
        url = next;
        body = undefined;
        continue;
      }
      const html = await response.text();
      if (response.status >= 500) fail({ kind: "api", status: response.status, message: `${url.host} answered ${response.status} on its sign-in page` });
      return { kind: "page", url, status: response.status, html, jar: cookies };
    }
    return fail(drift(`SPV's sign-in redirected more than ${MAX_HOPS} times`));
  };

const formBody = (form: SignInForm, values: Readonly<Record<string, string>>): URLSearchParams => {
  const body = new URLSearchParams();
  for (const [name, value] of form.fields) body.set(name, value);
  for (const [name, value] of Object.entries(values)) body.set(name, value);
  return body;
};

const where = (url: URL): string => `${url.host}${url.pathname}`;

export const makeLogin = (settings: Settings, keycloak: Keycloak, options: SignInOptions): LoginPort => {
  const random = options.random ?? ((n: number) => new Uint8Array(randomBytes(n)));

  const visit = async () => {
    const s = await settings.get();
    return { s, go: visitWith(options, s.redirectUri, siteOf(new URL(s.issuer).hostname)) };
  };

  /** The tokens a sign-in that came back to the app ends with. */
  const finish = async (back: string, signIn: SignInState) => {
    const redirect = parseRedirect(back);
    if (redirect.kind === "refused") return fail({ kind: "login_refused", step: "password", message: `SPV ended the sign-in: ${redirect.description ?? redirect.error}` });
    if (redirect.kind === "invalid") return fail(drift(`SPV's sign-in came back without a code (${redirect.message})`));
    if (redirect.state !== signIn.state) return fail(drift("SPV's sign-in came back for another sign-in (its state differs); nothing was kept"));
    return keycloak.exchange(redirect.code, signIn.verifier);
  };

  return {
    begin: async () => {
      const { s, go } = await visit();
      const pkce = pkceFrom(Buffer.from(random(48)).toString("base64url"));
      const state = newState((n) => random(n));
      const auth = new URL(`${s.issuer}/protocol/openid-connect/auth`);
      for (const [k, v] of Object.entries({
        client_id: s.clientId,
        redirect_uri: s.redirectUri,
        response_type: "code",
        scope: s.scopes.join(" "),
        state,
        prompt: "login",
        kc_idp_hint: "oidc",
        code_challenge: pkce.challenge,
        code_challenge_method: pkce.method,
      }))
        auth.searchParams.set(k, v);
      const page = await go([], auth.toString());
      if (page.kind === "back") return fail(drift("SPV's sign-in came back before asking for a password"));
      const form = passwordFormIn(formsIn(page.html, page.url)) ?? fail(drift(`SPV's sign-in page (${where(page.url)}) has no user name and password form`));
      return { jar: page.jar, form: { action: form.action, fields: form.fields }, verifier: pkce.verifier, state };
    },

    submitPassword: async (signIn, credentials): Promise<PasswordOutcome> => {
      const { go } = await visit();
      const page = await go(signIn.jar, signIn.form.action, formBody(signIn.form, { username: credentials.username, password: credentials.password, operation: "verify" }));
      if (page.kind === "back") return { kind: "signed_in", tokens: await finish(page.url, signIn) };
      const forms = formsIn(page.html, page.url);
      const code = codeFormIn(forms);
      if (code !== undefined) return { kind: "code_requested", signIn: { ...signIn, jar: page.jar, form: { action: code.action, fields: code.fields, codeField: codeFieldOf(code) } } };
      if (passwordFormIn(forms) !== undefined) return { kind: "refused", message: refusalIn(page.html) };
      return fail(drift(`after the password, SPV's sign-in showed neither the code form nor the password form (${where(page.url)}, status ${page.status})`));
    },

    submitCode: async (signIn, typed): Promise<CodeOutcome> => {
      const { go } = await visit();
      const page = await go(signIn.jar, signIn.form.action, formBody(signIn.form, { [signIn.form.codeField ?? "otp.user.otp"]: typed, operation: "verify" }));
      if (page.kind === "back") return { kind: "signed_in", tokens: await finish(page.url, signIn) };
      const forms = formsIn(page.html, page.url);
      if (codeFormIn(forms) !== undefined || passwordFormIn(forms) !== undefined) return { kind: "refused", message: refusalIn(page.html) };
      return fail(drift(`after the code, SPV's sign-in showed neither its app nor a form (${where(page.url)}, status ${page.status})`));
    },

    end: async (tokens) => {
      await keycloak.logout(tokens.refresh);
    },
  };
};

import { type AppError, drift, fail } from "./errors.js";

/**
 * Airbnb's pages are rendered by a single-page app that ships the data it
 * renders from as JSON, in `<script id="data-deferred-state-0">`. That JSON is
 * `{ niobeClientData: [[cacheKey, { data }], ...] }`: the GraphQL answers the
 * page was built from, keyed by the query's name and variables
 * ("StaysSearch:{...}", "StaysPdpSections:{...}"). Everything this server
 * reads comes from there; nothing is scraped from the visible HTML.
 */
const DEFERRED_STATE = /<script[^>]*\bid="data-deferred-state-0"[^>]*>([\s\S]*?)<\/script>/;

/** A page smaller than this, with no data in it, is a stub rather than a page (a real one is 0.5 to 1 MB). */
const STUB_BYTES = 20_000;

const HANDOFF_FORM = /<form[^>]+action="(https?:\/\/[^"/]+)\/v2\/domain_switch\/handoff"/i;
const COUNTRY_DOMAIN = /https?:\/\/(?:www\.)?airbnb\.[a-z.]{2,12}(?=[/"'\\?]|$)/gi;

/**
 * From some networks outside the US, www.airbnb.com answers 200 with a page
 * of about 1 KB ("Redirecting to www.airbnb.co.uk") whose form posts the
 * browser to `<country domain>/v2/domain_switch/handoff`, instead of the page
 * asked for (openbnb-org/mcp-server-airbnb issue 60). The country domain it
 * names, when it names one other than the host asked.
 */
export const redirectTargetOf = (html: string, askedHost: string): string | undefined => {
  const form = HANDOFF_FORM.exec(html)?.[1];
  if (form !== undefined && /(^|\.)airbnb\.[a-z.]{2,12}$/i.test(new URL(form).host)) return form;
  for (const match of html.matchAll(COUNTRY_DOMAIN)) {
    const host = new URL(match[0]).host;
    if (host !== askedHost) return `https://${host}`;
  }
  return undefined;
};

export const redirected = (target: string | undefined): AppError => ({
  kind: "redirected",
  target,
  message: `Airbnb answered with a redirect script${target === undefined ? "" : ` to ${target}`} instead of the page: it sends visitors from this network to a country site`,
});

/** Whether a body that carries no page data is a short redirect script rather than a page that lost its data. */
export const isHandoffStub = (html: string): boolean => html.length < STUB_BYTES && /domain_switch|redirect|location\.(href|replace)/i.test(html);

/** The cached GraphQL answers a page carries, by operation name ("StaysSearch", "StaysPdpSections"). */
export type PageData = ReadonlyMap<string, unknown>;

/**
 * The data a page was rendered from. Fails as `redirected` for the country
 * stub, and as `drift` for a page that should hold data and does not.
 */
export const pageDataOf = (html: string, askedHost: string): PageData => {
  const match = DEFERRED_STATE.exec(html);
  if (match?.[1] === undefined) {
    if (isHandoffStub(html)) return fail(redirected(redirectTargetOf(html, askedHost)));
    return fail(drift("the page has no data-deferred-state-0 script"));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return fail(drift("the data-deferred-state-0 script is not JSON"));
  }
  const entries = (parsed as { niobeClientData?: unknown }).niobeClientData;
  if (!Array.isArray(entries)) return fail(drift("the page data has no niobeClientData list"));
  const out = new Map<string, unknown>();
  for (const entry of entries) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    const name = entry[0].split(":", 1)[0] ?? entry[0];
    out.set(name, (entry[1] as { data?: unknown } | undefined)?.data);
  }
  return out;
};

/** The answer of one operation, or drift naming what is missing. */
export const operation = (data: PageData, name: string): unknown => {
  const found = data.get(name);
  if (found === undefined || found === null) return fail(drift(`the page carries no ${name} data (it carries ${[...data.keys()].join(", ") || "none"})`));
  return found;
};

/** A path into untyped JSON; undefined wherever a step is missing. */
export const at = (value: unknown, ...path: readonly (string | number)[]): unknown => {
  let here: unknown = value;
  for (const step of path) {
    if (here === null || typeof here !== "object") return undefined;
    here = (here as Record<string | number, unknown>)[step];
  }
  return here;
};

export const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);
export const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
export const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** Airbnb's user-written text, in the reader's language where Airbnb translated it. */
export const ugc = (value: unknown): string | undefined =>
  text(at(value, "localizedStringWithTranslationPreference")) ?? text(at(value, "localizedString")) ?? text(at(value, "source"));

const ENTITIES: Readonly<Record<string, string>> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** HTML's entities, read in one pass: `&amp;lt;` is the text `&lt;`, not `<`. One that names no character stays as written. */
const decodeEntities = (html: string): string =>
  html.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (whole, hex?: string, decimal?: string, name?: string) => {
    if (name !== undefined) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** Airbnb's description HTML as plain text: paragraphs and line breaks kept, tags dropped. */
export const plainText = (html: string): string =>
  decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h\d)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/**
 * The key airbnb.com's web app sends with its own API calls. Every page
 * carries it in its bootstrap data (`"api_config":{"key":"..."}`); it
 * identifies the web client, not a user, and grants nothing a visitor's
 * browser does not already have.
 */
export const apiKeyOf = (html: string): string | undefined => /"api_config":\{"key":"([A-Za-z0-9]{16,64})"/.exec(html)?.[1];


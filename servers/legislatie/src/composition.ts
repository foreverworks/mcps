import { type Documents, makeDocuments } from "./app/documents.js";
import type { Deps, PortalPort } from "./app/ports.js";
import { makePortal } from "./infra/portal.js";

/** A parsed page is served for six hours before the portal is asked again. */
export const DEFAULT_FRESH_HOURS = 6;
/** A code's page is several MB parsed, so only a few are kept at once. */
export const DEFAULT_KEEP = 6;
export const MAX_KEEP = 50;
const HOUR_MS = 3_600_000;

export type BuildOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  /** Stands in for the portal in tests. */
  readonly portal?: PortalPort;
};

const numberFrom = (env: NodeJS.ProcessEnv, name: string, fallback: number, valid: (n: number) => boolean, expected: string): number => {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!valid(value)) throw new Error(`${name} must be ${expected}, not "${raw}"`);
  return value;
};

/** LEGISLATIE_PORTAL_URL: an https origin (or one with a path prefix) that keeps the portal's paths, such as an egress proxy. */
const portalBaseFrom = (env: NodeJS.ProcessEnv): string | undefined => {
  const raw = env["LEGISLATIE_PORTAL_URL"]?.trim();
  if (raw === undefined || raw === "") return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`LEGISLATIE_PORTAL_URL must be an https address, not "${raw}"`);
  }
  if (url.protocol !== "https:" || url.search !== "" || url.hash !== "") throw new Error(`LEGISLATIE_PORTAL_URL must be an https address without a query, not "${raw}"`);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
};

/**
 * Where the portal is reached and what goes with every request: LEGISLATIE_PORTAL_URL, and LEGISLATIE_PORTAL_TOKEN
 * sent as a bearer token to it. A token without an address is refused at the start: it would go to the public portal.
 */
export const portalOptionsFrom = (env: NodeJS.ProcessEnv): { readonly base?: string; readonly headers?: Readonly<Record<string, string>> } => {
  const base = portalBaseFrom(env);
  const token = env["LEGISLATIE_PORTAL_TOKEN"]?.trim();
  if (token === undefined || token === "") return base === undefined ? {} : { base };
  if (base === undefined) throw new Error("LEGISLATIE_PORTAL_TOKEN is set without LEGISLATIE_PORTAL_URL: the token is for a proxy, and would go to the public portal");
  return { base, headers: { authorization: `Bearer ${token}` } };
};

/**
 * The composition root: the only module naming both a port and what
 * implements it. Nothing here touches the network; the portal is read when a
 * tool asks. A bad setting stops the start with the variable's name.
 */
export const buildApp = ({ env = process.env, now = Date.now, portal }: BuildOptions = {}): { readonly deps: Deps; readonly documents: Documents } => {
  const options = portalOptionsFrom(env);
  const deps: Deps = {
    portal: portal ?? makePortal(now, options),
    now,
    freshMs: numberFrom(env, "LEGISLATIE_FRESH_HOURS", DEFAULT_FRESH_HOURS, (n) => Number.isFinite(n) && n > 0 && n <= 24 * 30, "a number of hours above 0 and up to 720") * HOUR_MS,
    keep: numberFrom(env, "LEGISLATIE_KEEP", DEFAULT_KEEP, (n) => Number.isInteger(n) && n >= 1 && n <= MAX_KEEP, `a whole number from 1 to ${MAX_KEEP}`),
  };
  return { deps, documents: makeDocuments(deps) };
};

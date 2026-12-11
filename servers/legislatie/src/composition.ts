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

/**
 * The composition root: the only module naming both a port and what
 * implements it. Nothing here touches the network; the portal is read when a
 * tool asks. A bad setting stops the start with the variable's name.
 */
export const buildApp = ({ env = process.env, now = Date.now, portal }: BuildOptions = {}): { readonly deps: Deps; readonly documents: Documents } => {
  const deps: Deps = {
    portal: portal ?? makePortal(now, {}),
    now,
    freshMs: numberFrom(env, "LEGISLATIE_FRESH_HOURS", DEFAULT_FRESH_HOURS, (n) => Number.isFinite(n) && n > 0 && n <= 24 * 30, "a number of hours above 0 and up to 720") * HOUR_MS,
    keep: numberFrom(env, "LEGISLATIE_KEEP", DEFAULT_KEEP, (n) => Number.isInteger(n) && n >= 1 && n <= MAX_KEEP, `a whole number from 1 to ${MAX_KEEP}`),
  };
  return { deps, documents: makeDocuments(deps) };
};

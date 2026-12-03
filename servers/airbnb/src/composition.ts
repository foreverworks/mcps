import type { Sleep } from "@foreverworks/mcp-kit";

import type { Deps, Settings } from "./app/ports.js";
import { makeAirbnb } from "./infra/airbnb.js";

export const DEFAULT_BASE_URL = "https://www.airbnb.com";
export const DEFAULT_CURRENCY = "USD";
export const DEFAULT_MIN_INTERVAL_MS = 3000;
/** The only value of AIRBNB_IGNORE_ROBOTS that turns it on: a word, so nobody does it by typing `1`. */
export const IGNORE_ROBOTS_VALUE = "accept";

/** Honest about what it is and where its code lives, so Airbnb can tell it from a browser and reach its authors. */
export const userAgentOf = (version: string): string => `mcp-airbnb/${version} (+https://github.com/foreverworks/mcps; read-only trip planning)`;

const AIRBNB_HOST = /^(?:www\.)?airbnb\.[a-z]{2,3}(?:\.[a-z]{2})?$/;

/** The settings this server reads from its environment; a value it cannot use stops it at start, naming the variable. */
export const settingsFrom = (env: NodeJS.ProcessEnv, version: string): Settings => {
  const base = (env["AIRBNB_BASE_URL"] ?? "").trim() || DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error(`AIRBNB_BASE_URL is not an address: ${base}`);
  }
  if (url.protocol !== "https:" || !AIRBNB_HOST.test(url.host)) throw new Error(`AIRBNB_BASE_URL must be an https Airbnb domain such as https://www.airbnb.com or https://www.airbnb.de, not ${base}`);
  const currency = ((env["AIRBNB_CURRENCY"] ?? "").trim() || DEFAULT_CURRENCY).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`AIRBNB_CURRENCY must be an ISO 4217 code such as EUR or USD, not ${currency}`);
  const ignore = (env["AIRBNB_IGNORE_ROBOTS"] ?? "").trim();
  if (ignore !== "" && ignore !== IGNORE_ROBOTS_VALUE) throw new Error(`AIRBNB_IGNORE_ROBOTS takes one value, "${IGNORE_ROBOTS_VALUE}", meaning the operator accepts the risk the README describes; unset it to follow robots.txt`);
  return { baseUrl: url.origin, currency, ignoreRobots: ignore === IGNORE_ROBOTS_VALUE, userAgent: userAgentOf(version) };
};

const intervalFrom = (env: NodeJS.ProcessEnv): number => {
  const raw = (env["AIRBNB_MIN_INTERVAL_MS"] ?? "").trim();
  if (raw === "") return DEFAULT_MIN_INTERVAL_MS;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms < 1000) throw new Error(`AIRBNB_MIN_INTERVAL_MS must be a whole number of milliseconds, at least 1000, not ${raw}`);
  return ms;
};

/**
 * The composition root: the only module naming both a port and what
 * implements it. Nothing here touches the network; Airbnb is read when a tool
 * asks.
 */
export const buildDeps = (
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly fetch?: typeof fetch; readonly now?: () => number; readonly sleep?: Sleep; readonly version?: string } = {},
): Deps => {
  const { now = Date.now, version = "0.1.0" } = options;
  const settings = settingsFrom(env, version);
  const airbnb = makeAirbnb({
    baseUrl: settings.baseUrl,
    userAgent: settings.userAgent,
    minIntervalMs: intervalFrom(env),
    now,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  });
  return { airbnb, settings, now };
};

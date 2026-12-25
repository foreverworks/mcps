import { drift, fail } from "../../domain/errors.js";

/**
 * SPV's run-time settings: the web app reads them from `/spv/env-config.js`
 * (public), a script of `"KEY": "value"` pairs naming its API, its FlowX
 * workspace and app, and its Keycloak client. Read here with a pattern,
 * never run.
 */
export type PortalSettings = {
  /** The API's origin (https://api-spv.anaf.ro). */
  readonly api: string;
  /** Where the process runtime answers under it (`/onboarding`). */
  readonly processPath: string;
  readonly workspace: string;
  readonly app: string;
  /** Keycloak's realm (`.../realms/<name>`). */
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
};

const NEEDED = ["BASE_API_URL", "PROCESS_API_PATH", "WORKSPACE_ID", "APP_ID", "KEYCLOAK_ISSUER", "KEYCLOAK_CLIENT_ID", "KEYCLOAK_REDIRECT_URI", "KEYCLOAK_SCOPES"] as const;

const trimSlash = (s: string): string => s.replace(/\/+$/, "");

/** The settings in the script's text, or a drift naming the keys it lacks. Pure. */
export const settingsIn = (script: string): PortalSettings => {
  const pairs = new Map([...script.matchAll(/"([A-Z_]+)":\s*"([^"]*)"/g)].map((m) => [m[1] ?? "", m[2] ?? ""] as const));
  const missing = NEEDED.filter((k) => (pairs.get(k) ?? "") === "");
  if (missing.length > 0) fail(drift(`SPV's env-config.js lacks ${missing.join(", ")}`));
  const get = (k: (typeof NEEDED)[number]): string => pairs.get(k) ?? "";
  const path = get("PROCESS_API_PATH");
  return {
    api: trimSlash(get("BASE_API_URL")),
    processPath: `/${trimSlash(path).replace(/^\/+/, "")}`,
    workspace: get("WORKSPACE_ID"),
    app: get("APP_ID"),
    issuer: trimSlash(get("KEYCLOAK_ISSUER")),
    clientId: get("KEYCLOAK_CLIENT_ID"),
    redirectUri: get("KEYCLOAK_REDIRECT_URI"),
    scopes: get("KEYCLOAK_SCOPES").split(/\s+/).filter((s) => s !== ""),
  };
};

const HOUR_MS = 3_600_000;

/** The settings, read once an hour (an ANAF release may move them), and again after `forget`. */
export const makeSettings = (read: () => Promise<string>, now: () => number) => {
  let cached: { readonly settings: PortalSettings; readonly atMs: number } | undefined;
  return {
    get: async (): Promise<PortalSettings> => {
      if (cached !== undefined && now() - cached.atMs < HOUR_MS) return cached.settings;
      const settings = settingsIn(await read());
      cached = { settings, atMs: now() };
      return settings;
    },
    forget: (): void => {
      cached = undefined;
    },
  };
};

export type Settings = ReturnType<typeof makeSettings>;

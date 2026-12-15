import { stateDirOf, withoutTrailingSlashes } from "@foreverworks/mcp-kit";

/**
 * Settings, from the environment only.
 *
 * ONRC_STATE_DIR is where the session and a begun login live; unset, the
 * kit's one default for state (packages/mcp-kit, env.ts). Under a service it
 * belongs in a directory only the service's user can read. The rest name the
 * portal and its Keycloak, and default to the public ones, so another
 * deployment (a test realm, a mirror) is a variable away:
 *
 * - ONRC_ISSUER: the realm, `https://sso.onrc.ro/realms/onrc`
 * - ONRC_CLIENT_ID: the portal's own public client, `frontoffice-app`
 * - ONRC_PORTAL: `https://myportal.onrc.ro`
 * - ONRC_REDIRECT_URI: where Keycloak sends the browser back. It must be one
 *   the client registers, so by default the portal's own
 *   `static-pages/silent-check-sso.html`: a static page that does nothing when
 *   opened as a tab, so the code stays in the address bar unspent.
 * - ONRC_SCOPES: space-separated, `openid`
 * - ONRC_LOGIN_SCRIPT: a command this deployment has that runs a login end to
 *   end (begins it, brings the user the link, completes it), named in the
 *   remedy when set
 * - ONRC_DATASET: the Hugging Face dataset the procedures are read from,
 *   `owner/name`, default `foreverworks/surse-oficiale-ro`
 * - ONRC_DATASET_HUB: the Hub's origin, default `https://huggingface.co`; a
 *   mirror is a variable away
 * - ONRC_KEEPALIVE_MIN: refresh the session every N minutes while one exists,
 *   so an idle SSO session does not lapse between the user's tasks; 0 (off)
 *   by default
 */
export type AppConfig = {
  readonly stateDir: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly portal: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly loginScript: string | undefined;
  readonly keepaliveMin: number;
  /** The dataset of published procedures, `owner/name`, and the Hub that serves it. */
  readonly dataset: string;
  readonly datasetHub: string;
};

const trimmed = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value ? value : undefined;
};

/**
 * What names the portal and its Keycloak, the part of the settings that is
 * not about where a deployment keeps state. Both the server (from the
 * environment) and the library (from the caller's options) get their defaults
 * here, so there is one place that says what the public portal is.
 */
export type PortalSettings = Pick<AppConfig, "issuer" | "clientId" | "portal" | "redirectUri" | "scopes">;

export const portalSettings = (given: Partial<{ [K in keyof PortalSettings]: PortalSettings[K] | undefined }> = {}): PortalSettings => {
  const portal = withoutTrailingSlashes(given.portal ?? "https://myportal.onrc.ro");
  return {
    issuer: withoutTrailingSlashes(given.issuer ?? "https://sso.onrc.ro/realms/onrc"),
    clientId: given.clientId ?? "frontoffice-app",
    portal,
    redirectUri: given.redirectUri ?? `${portal}/static-pages/silent-check-sso.html`,
    scopes: given.scopes ?? ["openid"],
  };
};

const DATASET_NAME = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;

/** The dataset's name and the Hub's origin. A setting that cannot be read stops the start, naming the variable. */
const datasetFrom = (env: NodeJS.ProcessEnv): Pick<AppConfig, "dataset" | "datasetHub"> => {
  const dataset = trimmed(env, "ONRC_DATASET") ?? "foreverworks/surse-oficiale-ro";
  if (!DATASET_NAME.test(dataset)) throw new Error(`ONRC_DATASET "${dataset}" is not a dataset name: write it as owner/name`);
  const hub = withoutTrailingSlashes(trimmed(env, "ONRC_DATASET_HUB") ?? "https://huggingface.co");
  if (!/^https?:\/\/[^\s/]+$/.test(hub)) throw new Error(`ONRC_DATASET_HUB "${hub}" is not an origin: write it as https://host`);
  return { dataset, datasetHub: hub };
};

export const configFrom = (env: NodeJS.ProcessEnv): AppConfig => {
  const stateDir = stateDirOf(env, "onrc", "ONRC_STATE_DIR");
  const keepalive = Number(trimmed(env, "ONRC_KEEPALIVE_MIN") ?? "0");
  const scopes = trimmed(env, "ONRC_SCOPES")?.split(/\s+/).filter((s) => s !== "");
  return {
    stateDir,
    ...portalSettings({ issuer: trimmed(env, "ONRC_ISSUER"), clientId: trimmed(env, "ONRC_CLIENT_ID"), portal: trimmed(env, "ONRC_PORTAL"), redirectUri: trimmed(env, "ONRC_REDIRECT_URI"), scopes }),
    loginScript: trimmed(env, "ONRC_LOGIN_SCRIPT"),
    keepaliveMin: Number.isFinite(keepalive) && keepalive > 0 ? keepalive : 0,
    ...datasetFrom(env),
  };
};

/** Keycloak's endpoints under a realm (OpenID Connect discovery names them; these are its fixed paths). */
export const endpoints = (issuer: string) => ({
  authorize: `${issuer}/protocol/openid-connect/auth`,
  token: `${issuer}/protocol/openid-connect/token`,
  logout: `${issuer}/protocol/openid-connect/logout`,
});

import { isLoopbackAddress, withoutTrailingSlashes } from "@foreverworks/mcp-kit";

import { parsePasswordHash, type PasswordHash } from "./password.js";

/** What the issuer runs with, read from the environment once at start. */
export type IssuerSettings = {
  /** The issuer's public address, exactly as clients reach it; it is the `iss` of every token. */
  readonly issuer: string;
  readonly host: string;
  readonly port: number;
  /** The resource servers (MCP server URLs) tokens may be issued for; the first is the default. */
  readonly resources: readonly string[];
  readonly user: string;
  readonly password: PasswordHash;
  /** When set, the only redirect URIs a client may use; otherwise any address its registration names. */
  readonly redirectUris: readonly string[] | undefined;
  readonly accessTokenTtl: number;
};

const list = (text: string | undefined): string[] => (text ?? "").split(/[\s,]+/).filter((item) => item.length > 0);

/** The errors name the variable and never quote it: they end in the log, and an address can carry a password. */
const httpsOrLoopback = (name: string, text: string): string => {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${name} is not an address`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackAddress(url.hostname.replace(/^\[|\]$/g, "")))) {
    throw new Error(`${name} must be an https address (plain http only on this machine)`);
  }
  if (url.search !== "" || url.hash !== "") throw new Error(`${name} must have no query or fragment`);
  if (url.username !== "" || url.password !== "") throw new Error(`${name} must carry no user name or password`);
  return withoutTrailingSlashes(text);
};

const port = (name: string, text: string | undefined, fallback: number): number => {
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`${name} is not a port`);
  return value;
};

export const issuerSettingsFrom = (env: NodeJS.ProcessEnv): IssuerSettings => {
  const issuerText = env.OAUTH_TESTBED_ISSUER;
  if (issuerText === undefined || issuerText === "") throw new Error("set OAUTH_TESTBED_ISSUER to the issuer's public address, such as https://auth.example.com");
  const resources = list(env.OAUTH_TESTBED_RESOURCES).map((resource) => httpsOrLoopback("OAUTH_TESTBED_RESOURCES", resource));
  if (resources.length === 0) throw new Error("set OAUTH_TESTBED_RESOURCES to the MCP server address tokens are for, such as https://mcp.example.com/mcp");
  const hash = env.OAUTH_TESTBED_PASSWORD_SCRYPT;
  if (hash === undefined || hash === "") throw new Error("set OAUTH_TESTBED_PASSWORD_SCRYPT to the test user's password hash, made with `oauth-testbed hash-password`");
  const redirectUris = list(env.OAUTH_TESTBED_REDIRECT_URIS);
  const ttl = env.OAUTH_TESTBED_ACCESS_TOKEN_TTL;
  const accessTokenTtl = ttl === undefined || ttl === "" ? 600 : Number(ttl);
  if (!Number.isInteger(accessTokenTtl) || accessTokenTtl < 30 || accessTokenTtl > 86400) throw new Error("OAUTH_TESTBED_ACCESS_TOKEN_TTL is not 30 to 86400 seconds");
  return {
    issuer: httpsOrLoopback("OAUTH_TESTBED_ISSUER", issuerText),
    host: env.OAUTH_TESTBED_HOST === undefined || env.OAUTH_TESTBED_HOST === "" ? "127.0.0.1" : env.OAUTH_TESTBED_HOST,
    port: port("OAUTH_TESTBED_PORT", env.OAUTH_TESTBED_PORT, 8080),
    resources,
    user: env.OAUTH_TESTBED_USER === undefined || env.OAUTH_TESTBED_USER === "" ? "tester" : env.OAUTH_TESTBED_USER,
    password: parsePasswordHash(hash),
    redirectUris: redirectUris.length === 0 ? undefined : redirectUris,
    accessTokenTtl,
  };
};

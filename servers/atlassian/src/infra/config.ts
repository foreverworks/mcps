import { isSecureUrl, stateDirOf } from "@foreverworks/mcp-kit";

import type { Config } from "../app/ports.js";
import { parseAccess } from "../domain/access.js";

export const DEFAULT_UPSTREAM = "https://mcp.atlassian.com/v2/mcp";
/** A loopback address nothing needs to listen on: the browser lands there and the person copies the address. */
export const DEFAULT_REDIRECT = "http://localhost:8978/callback";

export const configFrom = (env: NodeJS.ProcessEnv): Config => {
  const scope = env["ATLASSIAN_SCOPE"]?.trim();
  const redirectUri = env["ATLASSIAN_REDIRECT_URI"]?.trim() || DEFAULT_REDIRECT;
  // Plain throws: a process whose sign-in would land somewhere unsafe, or ask for the wrong permissions, must not start.
  if (!isSecureUrl(redirectUri)) throw new Error(`ATLASSIAN_REDIRECT_URI "${redirectUri}" must be an https address, or an http one on a loopback host`);
  return {
    upstreamUrl: env["ATLASSIAN_MCP_URL"]?.trim() || DEFAULT_UPSTREAM,
    redirectUri,
    access: parseAccess(env["ATLASSIAN_ACCESS"]),
    ...(scope ? { scope } : {}),
    clientName: "MCP bridge for Atlassian",
  };
};

export const stateDirFrom = (env: NodeJS.ProcessEnv): string => stateDirOf(env, "atlassian", "ATLASSIAN_STATE_DIR");

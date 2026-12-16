/**
 * Where a credential may go. The sign-in documents Atlassian serves name the
 * authorization, token and registration endpoints; a document that was
 * tampered with in transit could name any address, and the code and refresh
 * token would follow. So every endpoint must sit on one of two origins: the
 * MCP server's own and Atlassian's sign-in service. A loopback http address
 * is allowed only when the MCP server's own address is one (a test).
 */

/** The MCP server and the sign-in service of Atlassian's hosted MCP server. */
export const ATLASSIAN_ORIGINS: readonly string[] = ["https://mcp.atlassian.com", "https://auth.atlassian.com"];

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

const originOf = (address: string): string | undefined => {
  try {
    return new URL(address).origin;
  } catch {
    return undefined;
  }
};

/** The origins a sign-in for this MCP server may use: Atlassian's two, and the MCP server's own address when it is another one. */
export const allowedOrigins = (upstreamUrl: string): readonly string[] => {
  const own = originOf(upstreamUrl);
  return own === undefined || ATLASSIAN_ORIGINS.includes(own) ? ATLASSIAN_ORIGINS : [...ATLASSIAN_ORIGINS, own];
};

/** Whether `endpoint` is an https address (or loopback http) on an origin this MCP server's sign-in may use. */
export const originAllowed = (upstreamUrl: string, endpoint: string): boolean => {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) return false;
    return allowedOrigins(upstreamUrl).includes(url.origin);
  } catch {
    return false;
  }
};

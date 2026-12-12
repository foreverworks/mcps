import { Agent, setGlobalDispatcher } from "undici";

/**
 * Keep upstream TLS connections for MCP_KEEPALIVE_MS instead of Node's 4 s,
 * because an agent's calls arrive seconds apart and each new connection to an
 * API pays a TLS handshake. Unset leaves Node's default.
 *
 * The connections stay HTTP/1.1 (`allowH2: false`): undici 8 made HTTP/2 its
 * default, and moving every API the servers wrap to another protocol is a
 * change of its own, not a side effect of a dependency update.
 */
export const installKeepAlive = (env: NodeJS.ProcessEnv): void => {
  const ms = Number(env["MCP_KEEPALIVE_MS"] ?? "");
  if (!Number.isFinite(ms) || ms <= 0) return;
  setGlobalDispatcher(new Agent({ keepAliveTimeout: ms, keepAliveMaxTimeout: ms, connections: 16, allowH2: false }));
};

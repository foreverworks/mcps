/**
 * MCP_HTTP_UNMETERED_TOKEN_SHA256: tokens whose holders skip a public server's
 * rate limit, for an operator's own clients (a scheduled job, a status page)
 * that would otherwise spend the share meant for strangers. Such a caller
 * sends `Authorization: Bearer <token>` and is let past the rate limit and
 * nothing else: the same host, path, body and time limits, the same tools
 * under the same ceiling, and an audit line naming it `public-unmetered`
 * (PUBLIC_UNMETERED_CLIENT in serve/public.ts) instead of `public`.
 *
 * The server keeps only each token's SHA-256, so the configuration (an
 * environment file, a Worker's variables) never holds a token itself. A token
 * that does not match is no error: the request is a public one like any other.
 *
 * Web Crypto (`crypto.subtle`), which Node and Workers both have, digests the
 * token presented; the digest is compared with every configured one, all of
 * their bytes, so the time taken says nothing about which one nearly matched.
 */

/** A configured digest: 32 bytes. */
export type UnmeteredDigest = Uint8Array;

const HEX_DIGEST = /^[0-9a-f]{64}$/;

/** MCP_HTTP_UNMETERED_TOKEN_SHA256: SHA-256 digests in hex, separated by commas. Anything else is a process that must not start. */
export const unmeteredFrom = (raw: string): readonly UnmeteredDigest[] => {
  const entries = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) throw new Error(`MCP_HTTP_UNMETERED_TOKEN_SHA256 "${raw}" names no digest`);
  return entries.map((entry) => {
    if (!HEX_DIGEST.test(entry)) {
      throw new Error(`MCP_HTTP_UNMETERED_TOKEN_SHA256 entry "${entry.slice(0, 8)}..." is not a SHA-256 digest: write the 64 hex digits sha256sum prints for the token`);
    }
    return Uint8Array.from(entry.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  });
};

/** Whether two digests are equal, looking at every byte whatever the first difference. */
const same = (a: Uint8Array, b: Uint8Array): boolean => {
  let difference = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
};

/**
 * Whether an Authorization header carries a token whose digest is one of
 * `digests`. Every digest is compared, matched or not. No digests, no header
 * or an empty token is never a match.
 */
export const isUnmetered = async (header: string | null | undefined, digests: readonly UnmeteredDigest[]): Promise<boolean> => {
  if (digests.length === 0 || header?.startsWith("Bearer ") !== true) return false;
  const token = header.slice("Bearer ".length);
  if (token.length === 0) return false;
  const presented = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return digests.map((digest) => same(presented, digest)).reduce((any, match) => any || match, false);
};

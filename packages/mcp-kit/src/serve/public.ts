import { isIP, isIPv4, isIPv6 } from "node:net";

import type { ToolPolicy } from "../policy.js";
import { ceilingRefusing, type GuardSettings } from "./confirm.js";
import { FILES_VARIABLES } from "./files.js";
import { type UnmeteredDigest, unmeteredFrom } from "./unmetered.js";

/**
 * A server anyone may call, with no sign-in (MCP_HTTP_PUBLIC_HOSTS): for one
 * whose tools read public data, such as a central bank's exchange rates,
 * hosted at a public HTTPS address that a reverse proxy forwards to its
 * loopback port. ChatGPT and Claude connect to such a server from their own
 * machines, with no credentials at all.
 *
 * Only who is let in changes, and how callers are told apart; the route, the
 * guard and the limits on a request's size and time are the token server's.
 * The proxy owns everything a public address needs that is not MCP: TLS, the
 * firewall, and any static file (a privacy page, `/.well-known/...`).
 */

/**
 * The client name of every public caller, for the guard and the audit line.
 * Never an address: an audit line with one would be a log of personal data.
 */
export const PUBLIC_CLIENT = "public";

/**
 * The client name of a public caller whose token skips the rate limit
 * (MCP_HTTP_UNMETERED_TOKEN_SHA256, serve/unmetered.ts): still a public
 * caller, held to the same ceiling (checkPublic checks both names), told
 * apart in the audit line only.
 */
export const PUBLIC_UNMETERED_CLIENT = "public-unmetered";

/** A host name the proxy forwards, and the port clients reach it on (443 unless listed with another). */
export type PublicHost = { readonly name: string; readonly port: number };

/** A host name MCP_HTTP_ALLOWED_HOSTS lists: any port when it names none, else that port as the request's Host header writes it. */
export type AllowedHost = { readonly name: string; readonly port: number | undefined };

const HTTPS_PORT = 443;

/** A DNS name: dot-separated labels of letters, digits and inner hyphens, at most 63 characters each. */
export const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * A host as written in a Host header or the list: its name in lower case
 * without a trailing dot, and its port if it carries one. Undefined for an IP
 * literal in brackets, which no listed name matches, and for a port that is
 * not one.
 */
export const hostPort = (text: string): { readonly name: string; readonly port: number | undefined } | undefined => {
  const value = text.trim().toLowerCase();
  if (value.startsWith("[")) return undefined;
  const colon = value.lastIndexOf(":");
  const name = (colon < 0 ? value : value.slice(0, colon)).replace(/\.$/, "");
  if (colon < 0) return { name, port: undefined };
  const port = value.slice(colon + 1);
  return /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535 ? { name, port: Number(port) } : undefined;
};

/**
 * MCP_HTTP_PUBLIC_HOSTS: the host names the proxy forwards, separated by
 * commas, each with `:<port>` when clients reach it on a port other than 443.
 * A list that names nothing, or an entry that is not a host name (a URL, say),
 * is a process that must not start.
 */
export const publicHostsFrom = (raw: string): readonly PublicHost[] => {
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) throw new Error(`MCP_HTTP_PUBLIC_HOSTS "${raw}" names no host`);
  return entries.map((entry) => {
    const parsed = hostPort(entry);
    if (parsed === undefined || !HOST_NAME.test(parsed.name)) {
      throw new Error(`MCP_HTTP_PUBLIC_HOSTS entry "${entry}" is not a host name: write rates.example.com, or rates.example.com:8443 for a port other than 443`);
    }
    return { name: parsed.name, port: parsed.port ?? HTTPS_PORT };
  });
};

/**
 * Whether a request's Host header is one this server answers: the loopback
 * ones for its own port (a health check on the machine, or a proxy that sends
 * its upstream's address), on a public server each listed name, with or
 * without its port, and on any server each of MCP_HTTP_ALLOWED_HOSTS
 * (serve/bind.ts). Anything else was not meant for this server, and on
 * loopback it is how a DNS-rebinding page shows itself.
 */
export const hostAccepted = (
  header: string | undefined,
  bound: number | undefined,
  publicHosts: readonly PublicHost[],
  allowedHosts: readonly AllowedHost[] = [],
): boolean => {
  // No bound port (a Worker listens on none): no loopback name is this server's, only the listed ones.
  if (bound !== undefined && (header === `127.0.0.1:${bound}` || header === `localhost:${bound}`)) return true;
  const asked = hostPort(header ?? "");
  if (asked === undefined) return false;
  return (
    publicHosts.some((host) => host.name === asked.name && host.port === (asked.port ?? HTTPS_PORT)) ||
    allowedHosts.some((host) => host.name === asked.name && (host.port === undefined || host.port === asked.port))
  );
};

/** MCP_HTTP_CLIENT_IP_HEADER: a header name, in lower case as Node keys request headers. */
export const clientIpHeaderFrom = (raw: string): string => {
  const name = raw.trim().toLowerCase();
  if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) throw new Error(`MCP_HTTP_CLIENT_IP_HEADER "${raw}" is not a header name`);
  return name;
};

/** An address without the brackets and port some proxies write around it (`[2001:db8::1]:443`, `192.0.2.1:443`), and without an IPv6 zone. */
const bare = (text: string): string => {
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(text);
  const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(text);
  return (bracketed?.[1] ?? v4WithPort?.[1] ?? text).split("%", 1)[0] ?? "";
};

/** A dotted IPv4 address as the two 16-bit groups it fills at the end of an IPv6 one. */
const dotted = (v4: string): number[] => {
  const [a = 0, b = 0, c = 0, d = 0] = v4.split(".").map(Number);
  return [(a << 8) | b, (c << 8) | d];
};

/** A valid IPv6 address's eight groups, `::` expanded. */
const hextets = (address: string): readonly number[] => {
  const groups = (part: string): number[] => (part === "" ? [] : part.split(":").flatMap((g) => (g.includes(".") ? dotted(g) : [parseInt(g, 16)])));
  const [head = "", tail] = address.split("::");
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
};

/**
 * An address as a rate-limit key: an IPv4 address as itself (also when it
 * comes mapped into IPv6, so one caller is one key on either socket family),
 * an IPv6 address as its /64. One IPv6 host commonly holds a whole /64 and can
 * take a new address in it at will, so counting single addresses would let it
 * walk past its limit. Undefined for anything that is not an address.
 */
const addressKey = (text: string): string | undefined => {
  const address = bare(text.trim());
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return undefined;
  const groups = hextets(address);
  const [g6 = 0, g7 = 0] = groups.slice(6);
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return [g6 >> 8, g6 & 255, g7 >> 8, g7 & 255].join(".");
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
};

/**
 * The key a public caller's rate limit counts under: its address, from the
 * header the proxy sets when MCP_HTTP_CLIENT_IP_HEADER names one, else the
 * connection's own (which, behind a proxy, is the proxy's, so every caller
 * shares one bucket).
 *
 * The header's LAST address is the one taken. A proxy appends the address it
 * saw to an `X-Forwarded-For` the client may already have filled, so only the
 * last entry is not the client's to choose; a header holding one address
 * (`CF-Connecting-IP`) reads the same. A value that is not an address falls
 * back to the connection's.
 */
export const callerKey = (header: string | readonly string[] | undefined, socketAddress: string | undefined): string =>
  addressKey(callerAddress(header, socketAddress) ?? "") ?? "unknown";

/** The caller's address as callerKey reads it (the header's last one, else the connection's), bare; undefined when neither is an address. */
const callerAddress = (header: string | readonly string[] | undefined, socketAddress: string | undefined): string | undefined => {
  const value = typeof header === "string" ? header : (header ?? []).join(",");
  return [value.split(",").at(-1) ?? "", socketAddress ?? ""].map((text) => bare(text.trim())).find((address) => isIP(address) !== 0);
};

/**
 * A range of addresses that many people's requests come from together: a
 * platform that calls MCP servers from its own machines on behalf of its
 * users. Claude is one (claude.ai, Claude Desktop and the mobile apps reach a
 * remote connector from Anthropic's published outbound ranges,
 * 160.79.104.0/21 and 153.61.208.0/20 in December 2026), ChatGPT another. Counted by address, every user of such a platform
 * would share one caller's small limit, and one busy afternoon would refuse
 * them all; so a caller in a shared range counts under the range, at a rate
 * set for everyone behind it (MCP_HTTP_SHARED_RATE).
 *
 * `first` and `prefix` are over 128 bits, an IPv4 range as the IPv4-mapped
 * IPv6 one, so one comparison serves both families.
 */
export type SharedRange = { readonly text: string; readonly first: bigint; readonly prefix: number };

/** An address as 128 bits; an IPv4 one as its IPv4-mapped IPv6 form (::ffff:a.b.c.d). Undefined for anything that is not an address. */
const addressBits = (text: string): bigint | undefined => {
  const address = bare(text.trim());
  if (isIPv4(address)) return (0xffffn << 32n) | address.split(".").reduce((acc, octet) => (acc << 8n) | BigInt(Number(octet)), 0n);
  if (!isIPv6(address)) return undefined;
  return hextets(address).reduce((acc, group) => (acc << 16n) | BigInt(group), 0n);
};

/** The bits of an address a range compares: the first `prefix` of 128. */
const network = (bits: bigint, prefix: number): bigint => (prefix === 0 ? 0n : bits >> BigInt(128 - prefix));

/**
 * MCP_HTTP_SHARED_EGRESS: ranges in CIDR form (`160.79.104.0/21`,
 * `2001:db8::/32`), separated by commas. An entry that is not one, or whose
 * address has bits set past its prefix (a typo for another range, most often),
 * is a process that must not start. An IPv4 caller is compared as its
 * IPv4-mapped address, so `::/0` takes every caller, of either family.
 */
export const sharedRangesFrom = (raw: string): readonly SharedRange[] => {
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) throw new Error(`MCP_HTTP_SHARED_EGRESS "${raw}" names no range`);
  return entries.map((entry) => {
    const [address = "", length = "", ...rest] = entry.split("/");
    // The address exactly as written: no brackets, port, zone or space, which a caller's address may carry and a range may not.
    const bits = isIP(address) === 0 || address.includes("%") ? undefined : addressBits(address);
    const v4 = isIPv4(address);
    const max = v4 ? 32 : 128;
    if (bits === undefined || rest.length > 0 || !/^\d{1,3}$/.test(length) || Number(length) > max) {
      throw new Error(`MCP_HTTP_SHARED_EGRESS entry "${entry}" is not a range: write it as an address and a prefix length, 192.0.2.0/24 or 2001:db8::/32`);
    }
    const prefix = Number(length) + (v4 ? 96 : 0);
    if ((prefix === 0 ? 0n : network(bits, prefix) << BigInt(128 - prefix)) !== bits) {
      throw new Error(`MCP_HTTP_SHARED_EGRESS entry "${entry}" has bits set past its /${length}: write the range's first address`);
    }
    return { text: entry, first: bits, prefix };
  });
};

/** The shared range a caller's address is in (read as callerKey reads it), if any. */
export const sharedRangeOf = (
  header: string | readonly string[] | undefined,
  socketAddress: string | undefined,
  ranges: readonly SharedRange[],
): SharedRange | undefined => {
  const bits = addressBits(callerAddress(header, socketAddress) ?? "");
  return bits === undefined ? undefined : ranges.find((range) => network(bits, range.prefix) === network(range.first, range.prefix));
};

/**
 * The tools a public caller could run that are not `read`, each with its
 * class. A public server must have none: with no sign-in, anyone can call it,
 * so only tools that change nothing may run there. A `write` or `money` tool
 * may stay registered when a ceiling refuses it (MCP_MAX_ACCESS, or
 * MCP_CLIENT_MAX_ACCESS for the client `public`), because the guard refuses
 * every call by that same ceiling before the tool runs (ceilingRefusing).
 */
export const beyondRead = (policy: ToolPolicy, settings: GuardSettings, client: string = PUBLIC_CLIENT): readonly string[] =>
  Object.entries(policy)
    .filter(([, rule]) => rule.access !== "read" && ceilingRefusing(rule.access, settings, client) === undefined)
    .map(([name, rule]) => `${name} (${rule.access})`)
    .sort();

/**
 * Refuse to start a public server that could do anything but read, for any of
 * the client names a public caller comes in as: `public`, and with unmetered
 * tokens set, `public-unmetered` as well.
 */
export const checkPublic = (name: string, policy: ToolPolicy, settings: GuardSettings, clients: readonly string[] = [PUBLIC_CLIENT]): void => {
  const above = [...new Set(clients.flatMap((client) => beyondRead(policy, settings, client)))].sort();
  if (above.length === 0) return;
  throw new Error(
    `${name}: MCP_HTTP_PUBLIC_HOSTS serves this server with no sign-in, so anyone can call it, and only read tools may run there; ` +
      `${above.join(", ")} could. Set MCP_MAX_ACCESS=read to refuse every other tool, or serve it with tokens instead.`,
  );
};

/** How a public server tells its callers apart, read from the environment (`publicDoorFrom`). */
export type PublicDoorSettings = {
  readonly hosts: readonly PublicHost[];
  /** The header that carries each caller's address; the connection's address without one. */
  readonly clientIpHeader?: string;
  /** Ranges whose callers count together, at MCP_HTTP_SHARED_RATE (SharedRange). */
  readonly sharedRanges?: readonly SharedRange[];
  /** The digests of the tokens that skip the rate limit (serve/unmetered.ts). */
  readonly unmetered?: readonly UnmeteredDigest[];
};

/** The variables that put a server behind tokens, which a public one cannot be. */
export const TOKEN_VARIABLES = ["MCP_HTTP_TOKENS_DIR", "MCP_HTTP_TOKEN_FILE"] as const;

/**
 * A public server's door, from MCP_HTTP_PUBLIC_HOSTS (`publicHosts`, already
 * known to be set), MCP_HTTP_CLIENT_IP_HEADER, MCP_HTTP_SHARED_EGRESS and
 * MCP_HTTP_UNMETERED_TOKEN_SHA256: for the Node listener (serve.ts's
 * listenFrom) and the Worker (worker.ts) alike. Tokens and public hosts
 * together are a contradiction, and so are public hosts and file roots: with
 * no sign-in, anyone could read the files there through a tool that takes a
 * path. The same goes for the file endpoints, which exist only behind tokens.
 */
export const publicDoorFrom = (env: NodeJS.ProcessEnv, publicHosts: string): PublicDoorSettings => {
  const tokenSettings = TOKEN_VARIABLES.filter((name) => env[name]?.trim());
  if (tokenSettings.length > 0) {
    throw new Error(`MCP_HTTP_PUBLIC_HOSTS and ${tokenSettings.join(" and ")} are both set: a server is either open to anyone or behind tokens, not both`);
  }
  if (env["MCP_FILE_ROOTS"]?.trim()) {
    throw new Error("MCP_HTTP_PUBLIC_HOSTS and MCP_FILE_ROOTS are both set: with no sign-in, anyone could read the files there through a tool that takes a path");
  }
  const fileSettings = FILES_VARIABLES.filter((name) => env[name]?.trim());
  if (fileSettings.length > 0) {
    throw new Error(`MCP_HTTP_PUBLIC_HOSTS and ${fileSettings.join(" and ")} are both set: with no sign-in, anyone could read and write the files there`);
  }
  const ipHeader = env["MCP_HTTP_CLIENT_IP_HEADER"]?.trim();
  const sharedEgress = env["MCP_HTTP_SHARED_EGRESS"]?.trim();
  const unmetered = env["MCP_HTTP_UNMETERED_TOKEN_SHA256"]?.trim();
  return {
    hosts: publicHostsFrom(publicHosts),
    ...(ipHeader ? { clientIpHeader: clientIpHeaderFrom(ipHeader) } : {}),
    ...(sharedEgress ? { sharedRanges: sharedRangesFrom(sharedEgress) } : {}),
    ...(unmetered ? { unmetered: unmeteredFrom(unmetered) } : {}),
  };
};

/** A public caller: its client name, the bucket its rate counts under, and whether that is a shared range's or skipped. */
export type PublicCaller = { readonly client: string; readonly bucket: string; readonly shared?: true; readonly unmetered?: true };

/**
 * Step 1 of a public request (serve/gate.ts): anyone comes in, as the one
 * client `public` (or `public-unmetered`); each address has its own bucket,
 * except that every caller in one shared range has the range's.
 */
export const publicCallerOf = (
  header: string | readonly string[] | undefined,
  socketAddress: string | undefined,
  sharedRanges: readonly SharedRange[],
  unmetered: boolean,
): PublicCaller => {
  const range = sharedRangeOf(header, socketAddress, sharedRanges);
  return {
    client: unmetered ? PUBLIC_UNMETERED_CLIENT : PUBLIC_CLIENT,
    ...(range === undefined ? { bucket: callerKey(header, socketAddress) } : { bucket: range.text, shared: true as const }),
    ...(unmetered ? { unmetered: true as const } : {}),
  };
};

/** How the startup line describes a public server's door. */
export const describePublic = (door: PublicDoorSettings): string => {
  const { hosts, clientIpHeader, sharedRanges = [], unmetered = [] } = door;
  return (
    `for anyone, with no sign-in, as ${hosts.map((h) => (h.port === HTTPS_PORT ? h.name : `${h.name}:${h.port}`)).join(", ")}; ` +
    (clientIpHeader === undefined
      ? "callers told apart by the connection's address (behind a proxy that is the proxy's: set MCP_HTTP_CLIENT_IP_HEADER)"
      : `callers told apart by ${clientIpHeader}`) +
    (sharedRanges.length === 0 ? "" : `, those from ${sharedRanges.map((r) => r.text).join(", ")} counted together`) +
    (unmetered.length === 0 ? "" : `, ${unmetered.length} unmetered token${unmetered.length === 1 ? "" : "s"}`)
  );
};

/** MCP_HTTP_SHARED_RATE is the rate of the ranges MCP_HTTP_SHARED_EGRESS names, and means nothing without them. */
export const checkSharedRate = (env: NodeJS.ProcessEnv): void => {
  if (env["MCP_HTTP_SHARED_RATE"]?.trim() && !env["MCP_HTTP_SHARED_EGRESS"]?.trim()) throw new Error("MCP_HTTP_SHARED_RATE is set without MCP_HTTP_SHARED_EGRESS: name the ranges it is the rate of");
};

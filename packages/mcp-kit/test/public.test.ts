import { describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS } from "../src/serve/confirm.js";
import { allowedHostsFrom } from "../src/serve/bind.js";
import { beyondRead, callerKey, checkPublic, clientIpHeaderFrom, hostAccepted, publicHostsFrom, sharedRangeOf, sharedRangesFrom } from "../src/serve/public.js";
import type { ToolPolicy } from "../src/policy.js";

describe("publicHostsFrom", () => {
  it("reads host names, 443 unless one names its port, in lower case without a trailing dot", () => {
    expect(publicHostsFrom(" rates.example.com, Other.Example.org.:8443 ,")).toEqual([
      { name: "rates.example.com", port: 443 },
      { name: "other.example.org", port: 8443 },
    ]);
  });

  it("refuses a list that names nothing, and an entry that is not a host name", () => {
    expect(() => publicHostsFrom(" , ")).toThrow(/names no host/);
    expect(() => publicHostsFrom("https://rates.example.com")).toThrow(/"https:\/\/rates.example.com" is not a host name/);
    expect(() => publicHostsFrom("rates.example.com/mcp")).toThrow(/not a host name/);
    expect(() => publicHostsFrom("rates.example.com:0")).toThrow(/not a host name/);
    expect(() => publicHostsFrom("[2001:db8::1]")).toThrow(/not a host name/);
    expect(() => publicHostsFrom("-rates.example.com")).toThrow(/not a host name/);
  });
});

describe("hostAccepted", () => {
  const hosts = publicHostsFrom("rates.example.com,other.example.org:8443");

  it("takes the loopback hosts of the bound port, as a server with tokens does", () => {
    expect(hostAccepted("127.0.0.1:3000", 3000, [])).toBe(true);
    expect(hostAccepted("localhost:3000", 3000, [])).toBe(true);
    expect(hostAccepted("127.0.0.1:3001", 3000, [])).toBe(false);
    expect(hostAccepted("rates.example.com", 3000, [])).toBe(false);
    expect(hostAccepted(undefined, 3000, [])).toBe(false);
  });

  it("takes a listed name with or without its port, and nothing else", () => {
    expect(hostAccepted("rates.example.com", 3000, hosts)).toBe(true);
    expect(hostAccepted("RATES.example.com:443", 3000, hosts)).toBe(true);
    expect(hostAccepted("rates.example.com.", 3000, hosts)).toBe(true);
    expect(hostAccepted("other.example.org:8443", 3000, hosts)).toBe(true);
    expect(hostAccepted("127.0.0.1:3000", 3000, hosts)).toBe(true);
    expect(hostAccepted("rates.example.com:8443", 3000, hosts)).toBe(false);
    expect(hostAccepted("other.example.org", 3000, hosts)).toBe(false);
    expect(hostAccepted("evil.example", 3000, hosts)).toBe(false);
    expect(hostAccepted("rates.example.com.evil.example", 3000, hosts)).toBe(false);
    expect(hostAccepted("[2001:db8::1]:443", 3000, hosts)).toBe(false);
  });
});

describe("hostAccepted, with allowed hosts", () => {
  const allowed = allowedHostsFrom("mcp.internal,Svc.Example.org:8080");

  it("takes an allowed name on any port, or none, and one with a port on that port only", () => {
    expect(hostAccepted("mcp.internal", 3000, [], allowed)).toBe(true);
    expect(hostAccepted("mcp.internal:3000", 3000, [], allowed)).toBe(true);
    expect(hostAccepted("MCP.Internal:49152", 3000, [], allowed)).toBe(true);
    expect(hostAccepted("mcp.internal.", 3000, [], allowed)).toBe(true);
    expect(hostAccepted("svc.example.org:8080", 3000, [], allowed)).toBe(true);
    expect(hostAccepted("SVC.example.org:8080", 3000, [], allowed)).toBe(true);
    expect(hostAccepted("svc.example.org:9090", 3000, [], allowed)).toBe(false);
    expect(hostAccepted("svc.example.org", 3000, [], allowed)).toBe(false);
  });

  it("still takes the loopback hosts of the bound port, and refuses every name not listed", () => {
    expect(hostAccepted("127.0.0.1:3000", 3000, [], allowed)).toBe(true);
    expect(hostAccepted("localhost:3000", 3000, [], allowed)).toBe(true);
    expect(hostAccepted("localhost:3001", 3000, [], allowed)).toBe(false);
    expect(hostAccepted("evil.example", 3000, [], allowed)).toBe(false);
    expect(hostAccepted("mcp.internal.evil.example", 3000, [], allowed)).toBe(false);
    expect(hostAccepted("evil.example.mcp.internal", 3000, [], allowed)).toBe(false);
    expect(hostAccepted("[2001:db8::1]:8080", 3000, [], allowed)).toBe(false);
    expect(hostAccepted(undefined, 3000, [], allowed)).toBe(false);
  });

  it("adds to a public server's names without replacing them", () => {
    const hosts = publicHostsFrom("rates.example.com");
    expect(hostAccepted("rates.example.com", 3000, hosts, allowed)).toBe(true);
    expect(hostAccepted("mcp.internal:80", 3000, hosts, allowed)).toBe(true);
    expect(hostAccepted("mcp.internal:80", 3000, hosts)).toBe(false);
  });
});

describe("clientIpHeaderFrom", () => {
  it("is a header name in lower case, or a process that must not start", () => {
    expect(clientIpHeaderFrom(" CF-Connecting-IP ")).toBe("cf-connecting-ip");
    expect(() => clientIpHeaderFrom("x-forwarded-for: 1")).toThrow(/not a header name/);
  });
});

describe("callerKey", () => {
  it("takes the last address in the header, the one the proxy nearest the server added", () => {
    expect(callerKey("203.0.113.9, 198.51.100.7", "127.0.0.1")).toBe("198.51.100.7");
    expect(callerKey(["203.0.113.9", "198.51.100.7"], "127.0.0.1")).toBe("198.51.100.7");
    expect(callerKey("192.0.2.10", "127.0.0.1")).toBe("192.0.2.10");
  });

  it("drops a port, brackets and a zone around the address", () => {
    expect(callerKey("192.0.2.10:51234", undefined)).toBe("192.0.2.10");
    expect(callerKey("[2001:db8:1:2::9]:443", undefined)).toBe("2001:db8:1:2::/64");
    expect(callerKey(undefined, "2001:db8::1%eth0")).toBe("2001:db8:0:0::/64");
  });

  it("counts an IPv6 caller as its /64, and an IPv4 one mapped into IPv6 as itself", () => {
    expect(callerKey("2001:db8:aa:bb:1:2:3:4", undefined)).toBe("2001:db8:aa:bb::/64");
    expect(callerKey("2001:db8:aa:bb::ffff", undefined)).toBe("2001:db8:aa:bb::/64");
    expect(callerKey("2001:db8:aa:bc::1", undefined)).toBe("2001:db8:aa:bc::/64");
    expect(callerKey("::ffff:192.0.2.10", undefined)).toBe("192.0.2.10");
    expect(callerKey(undefined, "::ffff:c000:20a")).toBe("192.0.2.10");
    expect(callerKey("::", undefined)).toBe("0:0:0:0::/64");
  });

  it("falls back to the connection's address when the header is absent or holds no address", () => {
    expect(callerKey(undefined, "192.0.2.10")).toBe("192.0.2.10");
    expect(callerKey("", "192.0.2.10")).toBe("192.0.2.10");
    expect(callerKey("unknown", "192.0.2.10")).toBe("192.0.2.10");
    expect(callerKey("198.51.100.7, garbage", "192.0.2.10")).toBe("192.0.2.10");
    expect(callerKey(undefined, undefined)).toBe("unknown");
  });
});

describe("a public server's tools", () => {
  const reads: ToolPolicy = { rate: { access: "read" }, convert: { access: "read" } };
  const mixed: ToolPolicy = {
    ...reads,
    label: { access: "write" },
    pay: { access: "money", summary: () => "pay" },
  };

  it("may all be reads", () => {
    expect(beyondRead(reads, DEFAULT_SETTINGS)).toEqual([]);
    expect(() => checkPublic("rates", reads, DEFAULT_SETTINGS)).not.toThrow();
  });

  it("may not include a write or money tool that a call could run, and the error says why", () => {
    expect(beyondRead(mixed, DEFAULT_SETTINGS)).toEqual(["label (write)", "pay (money)"]);
    expect(beyondRead(mixed, { ...DEFAULT_SETTINGS, maxAccess: "write" })).toEqual(["label (write)"]);
    expect(() => checkPublic("rates", mixed, DEFAULT_SETTINGS)).toThrow(/rates: .*no sign-in, so anyone can call it.*label \(write\), pay \(money\) could.*MCP_MAX_ACCESS=read/);
  });

  it("may include them when a ceiling refuses every call to them: the server's own, or the one for the client `public`", () => {
    expect(beyondRead(mixed, { ...DEFAULT_SETTINGS, maxAccess: "read" })).toEqual([]);
    expect(beyondRead(mixed, { ...DEFAULT_SETTINGS, clientMaxAccess: { public: "read" } })).toEqual([]);
    expect(beyondRead(mixed, { ...DEFAULT_SETTINGS, clientMaxAccess: { someone: "read" } })).toEqual(["label (write)", "pay (money)"]);
  });
});

describe("sharedRangesFrom and sharedRangeOf", () => {
  // One of Anthropic's published outbound ranges for Claude's remote connectors, the case this exists for.
  const ranges = sharedRangesFrom("160.79.104.0/21, 2001:db8:a0::/48");

  it("finds the range an IPv4 caller is in, at either end of it, and nothing just outside", () => {
    expect(sharedRangeOf("160.79.104.0", undefined, ranges)?.text).toBe("160.79.104.0/21");
    expect(sharedRangeOf("160.79.111.255", undefined, ranges)?.text).toBe("160.79.104.0/21");
    expect(sharedRangeOf("160.79.112.0", undefined, ranges)).toBeUndefined();
    expect(sharedRangeOf("160.79.103.255", undefined, ranges)).toBeUndefined();
  });

  it("reads the caller's address as callerKey does: the header's last one, a mapped IPv4 one, else the connection's", () => {
    expect(sharedRangeOf("160.79.105.4, 198.51.100.7", "127.0.0.1", ranges)).toBeUndefined();
    expect(sharedRangeOf("198.51.100.7, 160.79.105.4", "127.0.0.1", ranges)?.text).toBe("160.79.104.0/21");
    expect(sharedRangeOf("::ffff:160.79.105.4", undefined, ranges)?.text).toBe("160.79.104.0/21");
    expect(sharedRangeOf("not an address", "160.79.105.4", ranges)?.text).toBe("160.79.104.0/21");
    expect(sharedRangeOf("[2001:db8:a0:7::1]:443", undefined, ranges)?.text).toBe("2001:db8:a0::/48");
    expect(sharedRangeOf("2001:db8:a1::1", undefined, ranges)).toBeUndefined();
  });

  it("refuses an entry that is not a range, or that names an address inside one instead of its first", () => {
    expect(() => sharedRangesFrom(" , ")).toThrow(/names no range/);
    expect(() => sharedRangesFrom("160.79.104.0")).toThrow(/is not a range/);
    expect(() => sharedRangesFrom("160.79.104.0/33")).toThrow(/is not a range/);
    expect(() => sharedRangesFrom("anthropic.com/21")).toThrow(/is not a range/);
    expect(() => sharedRangesFrom("160.79.105.0/21")).toThrow(/bits set past its \/21/);
    expect(() => sharedRangesFrom("160.79.104.0 /21")).toThrow(/is not a range/);
    expect(() => sharedRangesFrom("1.2.3.0:80/24")).toThrow(/is not a range/);
    expect(() => sharedRangesFrom("[2001:db8::]/32")).toThrow(/is not a range/);
    expect(() => sharedRangesFrom("2001:db8::%eth0/32")).toThrow(/is not a range/);
    expect(sharedRangesFrom("0.0.0.0/0, ::/0").map((r) => r.text)).toEqual(["0.0.0.0/0", "::/0"]);
  });

  it("matches the edges: a /0 of either family, and an IPv4-mapped IPv6 range", () => {
    expect(sharedRangeOf("203.0.113.5", undefined, sharedRangesFrom("0.0.0.0/0"))?.text).toBe("0.0.0.0/0");
    expect(sharedRangeOf("2001:db8::1", undefined, sharedRangesFrom("0.0.0.0/0"))).toBeUndefined();
    expect(sharedRangeOf("203.0.113.5", undefined, sharedRangesFrom("::/0"))?.text).toBe("::/0");
    expect(sharedRangeOf("192.0.2.77", undefined, sharedRangesFrom("::ffff:192.0.2.0/120"))?.text).toBe("::ffff:192.0.2.0/120");
    expect(sharedRangeOf("192.0.3.1", undefined, sharedRangesFrom("::ffff:192.0.2.0/120"))).toBeUndefined();
  });
});

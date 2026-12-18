/**
 * PORKBUN_CONFIRM_WRITES: off, the policy is what it always was; on, every
 * WRITE tool (and nothing read, nothing money) is confirmed with its own line;
 * `routing`, only the ROUTING ones. PORKBUN_FREE_RECORD_TYPES lets records of
 * the listed types through unasked. Money is confirmed whatever the settings
 * say: no value of them removes that.
 */
import { ACCESS_META, connectInMemory, guard, McpServer, needsPerson, REQUIRES_USER_META, type ToolArgs, type ToolPolicy, type ToolRule } from "@foreverworks/mcp-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildDeps } from "../src/composition.js";
import { CONFIRM_WRITES_VARIABLE, confirmWritesFrom, FREE_RECORD_TYPES_VARIABLE, freeRecordTypesFrom, RECORD_TYPES } from "../src/mcp/confirmWrites.js";
import { CLASSIFIED, policyFor, policyGaps } from "../src/mcp/policy.js";
import { CUT, LINE_MAX, LINED_WRITES, writeLine } from "../src/mcp/policy/writeLines.js";
import { registerAll } from "../src/mcp/register.js";
import { connect, json, keyFiles, stubFetch } from "./harness.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const catalog = buildDeps({}).porkbun.catalog;
const off = policyFor(catalog);
const on = policyFor(catalog, { confirmWrites: true });
const names = catalog.map((t) => t.name);

/** The line a user reads for this call, as the kit shows it. */
const shown = (policy: ToolPolicy, tool: string, args: ToolArgs): string => {
  const rule = policy[tool];
  if (rule === undefined || !needsPerson(rule)) throw new Error(`${tool} is not confirmed`);
  return `porkbun: ${rule.summary(args)}`;
};

describe("reading the setting", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["   ", false],
    ["false", false],
    ["0", false],
    ["off", false],
    ["OFF", false],
    ["true", true],
    ["1", true],
    ["on", true],
    ["On", true],
    [" TRUE ", true],
    ["routing", "routing"],
    ["Routing", "routing"],
    [" ROUTING ", "routing"],
  ] as const)("reads %j as %s", (value, expected) => {
    expect(confirmWritesFrom(value === undefined ? {} : { [CONFIRM_WRITES_VARIABLE]: value })).toBe(expected);
  });

  it.each(["yes", "no", "enabled", "2", "tru", "all", "route", "routings"])("stops the server at start on %j, naming the variable and the values", (value) => {
    expect(() => confirmWritesFrom({ [CONFIRM_WRITES_VARIABLE]: value })).toThrow(
      new RegExp(`PORKBUN_CONFIRM_WRITES "${value}" is not one of true, 1, on, routing, false, 0, off`),
    );
  });

  it("is off when unset, so an existing deployment is unchanged", () => {
    const unset = policyFor(catalog, {});
    for (const name of names) expect([unset[name]?.access, needsPerson(unset[name] as ToolRule)], name).toEqual([off[name]?.access, needsPerson(off[name] as ToolRule)]);
    for (const name of CLASSIFIED.write) expect(unset[name], name).toEqual({ access: "write" });
  });
});

describe("with the switch off", () => {
  it("leaves every write a plain write, as it always was", () => {
    for (const name of CLASSIFIED.write) expect(off[name], name).toEqual({ access: "write" });
  });

  it("confirms every money tool", () => {
    for (const name of CLASSIFIED.money) expect(off[name]?.access, name).toBe("money");
  });
});

describe("with the switch on", () => {
  it("marks every write tool confirmed, still a write, with a line of its own", () => {
    expect(CLASSIFIED.write.length).toBeGreaterThan(30);
    for (const name of CLASSIFIED.write) {
      const rule = on[name];
      expect(rule?.access, name).toBe("write");
      expect(rule !== undefined && "summary" in rule, name).toBe(true);
      expect(rule !== undefined && needsPerson(rule), name).toBe(true);
    }
  });

  it("changes nothing for a read: no rule gains a confirmation, none loses its class", () => {
    const reads = names.filter((name) => off[name]?.access === "read");
    expect(reads.length).toBeGreaterThan(40);
    for (const name of reads) expect(on[name], name).toEqual({ access: "read" });
    expect(on["export_dns_zone"]).toEqual({ access: "read" });
  });

  it("confirms exactly the writes: nothing else gains a confirmation", () => {
    const confirmedWrites = names.filter((name) => on[name]?.access === "write" && needsPerson(on[name] as ToolRule));
    expect(confirmedWrites.sort()).toEqual([...CLASSIFIED.write].sort());
  });

  it("gives every write a line for a call with no arguments and for an ordinary one: one line, 300 characters at most", () => {
    for (const name of CLASSIFIED.write) {
      for (const args of [{}, { domain: "example.com", record_id: "7", id: 7, path: "index.html", type: "A", name: "www", content: "203.0.113.10", dry_run: true }]) {
        const line = shown(on, name, args);
        expect(line, name).not.toMatch(/[\r\n]/);
        expect(line.length, name).toBeLessThanOrEqual(LINE_MAX);
        expect(line.length, name).toBeGreaterThan("porkbun: ".length + 8);
      }
    }
  });

  it("has a line of its own for every write the vendor offers today, none for a tool that is not one", () => {
    expect([...LINED_WRITES].sort()).toEqual([...CLASSIFIED.write].sort());
  });

  it("falls back to words for a write that has no line yet, naming the arguments and never their values", () => {
    expect(writeLine("rename_the_moon", { domain: "Example.com", secret_thing: "hunter2", dry_run: true })).toBe(
      "DRY RUN, nothing is changed: rename the moon on example.com (arguments: secret_thing; values not shown)",
    );
    expect(writeLine("rename_the_moon", {})).toBe("rename the moon");
  });
});

describe("money, whatever the switch says", () => {
  it("is confirmed with the same line on and off, and is the same set", () => {
    expect(CLASSIFIED.money.length).toBeGreaterThan(15);
    for (const name of CLASSIFIED.money) {
      expect(on[name]?.access, name).toBe("money");
      expect(off[name]?.access, name).toBe("money");
      const args = { domain: "example.com", cost_cents: 1108, amount_cents: 2500, status: "on", enabled: true, threshold_cents: 1000, address: "info", id: 7 };
      expect(shown(on, name, args), name).toBe(shown(off, name, args));
    }
  });

  it("has no setting that turns its confirmation off: no value of the variable changes a money rule", () => {
    for (const value of ["true", "false", "1", "0", "on", "off", ""]) {
      const policy = policyFor(catalog, { confirmWrites: confirmWritesFrom({ [CONFIRM_WRITES_VARIABLE]: value }) });
      for (const name of CLASSIFIED.money) expect(policy[name]?.access, `${name} with ${value}`).toBe("money");
    }
  });
});

describe("the exact lines", () => {
  it.each([
    [
      "create_dns_record",
      { domain: "Example.com", type: "a", name: "www", content: "203.0.113.10", ttl: 600 },
      'porkbun: add the DNS record A www.example.com with content "203.0.113.10", ttl 600 to example.com',
    ],
    ["create_dns_record", { domain: "example.com", type: "TXT", name: "@", content: "v=spf1 -all", prio: 5 }, 'porkbun: add the DNS record TXT example.com with content "v=spf1 -all", priority 5 to example.com'],
    ["create_dns_record", { domain: "example.com", type: "MX", content: "mail.example.net", dry_run: true }, 'porkbun: DRY RUN, nothing is changed: add the DNS record MX example.com with content "mail.example.net" to example.com'],
    ["update_dns_record", { domain: "example.com", record_id: "123", content: "198.51.100.7", ttl: 300 }, 'porkbun: change DNS record 123 of example.com to content "198.51.100.7", ttl 300'],
    ["update_dns_record", { domain: "example.com", record_id: "123" }, "porkbun: change DNS record 123 of example.com to no fields (nothing to change)"],
    ["delete_dns_record", { domain: "example.com", record_id: "123" }, "porkbun: delete DNS record 123 from example.com"],
    [
      "import_dns_records",
      { domain: "example.com", records: [{ name: "", type: "A", content: "203.0.113.10" }, { name: "www", type: "CNAME", content: "example.com" }] },
      "porkbun: add 2 records to the DNS zone of example.com",
    ],
    ["import_dns_records", { domain: "example.com", records_file: { path: "zone.json" } }, 'porkbun: add the records in the file "zone.json" to the DNS zone of example.com'],
    ["import_dns_records", { domain: "example.com", zone_file: { path: "example.com.zone" } }, 'porkbun: add the records in the zone file "example.com.zone" to the DNS zone of example.com'],
    ["import_dns_records", { domain: "example.com" }, "porkbun: add the records a live scan of the domain finds to the DNS zone of example.com"],
    ["restore_dns_zone", { domain: "example.com", snapshot_id: 12 }, "porkbun: restore the DNS zone of example.com to restore point 12, adding back what is missing and deleting nothing"],
    ["restore_dns_zone", { domain: "example.com", snapshot_id: 12, prune: true }, "porkbun: restore the DNS zone of example.com to restore point 12, and DELETE every record added since"],
    [
      "update_nameservers",
      { domain: "example.com", nameservers: ["ns1.example.net", "ns2.example.net"] },
      "porkbun: set the nameservers of example.com to ns1.example.net, ns2.example.net",
    ],
    ["create_dnssec_record", { domain: "example.com", keyTag: "2371", alg: "13", digestType: "2", digest: "ABCDEF" }, 'porkbun: add a DS record to example.com at the registry: key tag 2371, algorithm 13, digest type 2, digest "ABCDEF"'],
    ["delete_dnssec_record", { domain: "example.com", keyTag: "2371" }, "porkbun: delete the DS record with key tag 2371 from example.com at the registry"],
    ["create_glue_record", { domain: "example.com", subdomain: "ns1", ips: ["203.0.113.5", "2001:db8::5"] }, "porkbun: add the glue record ns1.example.com with addresses 203.0.113.5, 2001:db8::5 at the registry"],
    ["update_glue_record", { domain: "example.com", subdomain: "ns1", ips: ["203.0.113.6"] }, "porkbun: set the addresses of the glue record ns1.example.com to 203.0.113.6 at the registry"],
    ["delete_glue_record", { domain: "example.com", subdomain: "ns1" }, "porkbun: delete the glue record ns1.example.com at the registry"],
    [
      "create_url_forward",
      { domain: "example.com", subdomain: "shop", location: "https://shop.example.net", type: "permanent", includePath: "yes", wildcard: "no" },
      'porkbun: forward shop.example.com to https://shop.example.net/ (path and query not shown) as permanent, path kept, sub-subdomains not forwarded',
    ],
    ["delete_url_forward", { domain: "example.com", record_id: "9" }, "porkbun: delete URL forward 9 of example.com"],
    ["create_email_forward", { domain: "example.com", address: "info", forward_to: "ana@example.org" }, "porkbun: forward email sent to info@example.com to ana@example.org"],
    ["delete_email_forward", { domain: "example.com", address: "info@example.com", forward_to: "ana@example.org" }, "porkbun: stop forwarding email sent to info@example.com to ana@example.org"],
    ["prepare_transfer", { domain: "example.com" }, "porkbun: create the Porkbun DNS zone of example.com, whose inbound transfer is held"],
    [
      "deploy_site",
      { domain: "example.com", files: [{ path: "index.html", local_path: "dist/index.html" }, { path: "css/site.css", content_base64: "AA==", sha256: "00" }] },
      'porkbun: upload 2 files to the hosting of example.com, replacing any file at the same path: "index.html" from "dist/index.html", "css/site.css"',
    ],
    ["delete_hosting_file", { domain: "example.com", path: "old", recursive: true }, 'porkbun: delete "old" from the hosting of example.com, with everything in it'],
    ["make_hosting_dir", { domain: "example.com", path: "assets" }, 'porkbun: create the directory "assets" on the hosting of example.com'],
    ["delete_wp_credentials", { domain: "example.com", all: true }, "porkbun: revoke EVERY WordPress application password on example.com: whatever uses one stops signing in"],
    ["delete_hosting", { domain: "example.com" }, "porkbun: cancel the static hosting of example.com; Porkbun schedules its teardown, and a later re-provision is charged"],
    ["send_phone_verification_code", {}, "porkbun: send a verification code to the phone number on the account"],
    ["send_email_verification_code", {}, "porkbun: send a verification code to the email address on the account"],
    ["update_webhook", { id: 7, url: "https://hooks.example.com/pb/abc123?token=s3cr3t", events: ["dns.*"], status: "DISABLED" }, "porkbun: change webhook 7: url https://hooks.example.com/ (path and query not shown), events dns.*, status DISABLED"],
    ["test_webhook", { id: 7 }, "porkbun: send a test event to webhook 7"],
    ["resend_webhook", { id: 7 }, "porkbun: re-queue past delivery 7"],
    ["delete_webhook", { id: 7 }, "porkbun: delete webhook 7"],
    [
      "connect_domains_to_cloudflare",
      { domains: ["Example.com", "example.org"] },
      "porkbun: move the DNS of example.com, example.org to Cloudflare: its records are copied and the registry nameservers repointed",
    ],
    ["rollback_cloudflare_domain", { domain: "example.com" }, "porkbun: point the nameservers of example.com back at Porkbun, undoing its move to Cloudflare"],
    ["set_cloudflare_proxy", { domain: "example.com", enabled: false, records: ["@", "www"] }, "porkbun: turn the Cloudflare proxy OFF for @, www of example.com"],
    ["set_cloudflare_zone_settings", { domain: "example.com", ssl: "full", min_tls_version: "1.2" }, "porkbun: change the Cloudflare zone settings of example.com: ssl full, min_tls_version 1.2"],
    [
      "create_cloudflare_record",
      { domain: "example.com", type: "CNAME", name: "www", content: "example.com", proxied: true },
      'porkbun: add the Cloudflare record CNAME www.example.com with content "example.com", proxied to example.com',
    ],
    ["edit_cloudflare_record", { domain: "example.com", record_id: "1", priority: 10 }, "porkbun: change Cloudflare record 1 of example.com to priority 10"],
    [
      "edit_cloudflare_record",
      { domain: "example.com", record_id: "1", comment: "moved", data: { flags: 0, tag: "issue", value: "ca.example.net" } },
      'porkbun: change Cloudflare record 1 of example.com to data {"flags":0,"tag":"issue","value":"ca.example.net"}, comment "moved"',
    ],
    [
      "create_cloudflare_record",
      { domain: "example.com", type: "MX", name: "@", content: "mail.example.net", priority: 10, comment: "mail" },
      'porkbun: add the Cloudflare record MX example.com with content "mail.example.net", priority 10, comment "mail" to example.com',
    ],
    [
      "create_cloudflare_record",
      { domain: "example.com", type: "CAA", name: "@", data: { flags: 0, tag: "issue", value: "ca.example.net" } },
      'porkbun: add the Cloudflare record CAA example.com with data {"flags":0,"tag":"issue","value":"ca.example.net"} to example.com',
    ],
    ["edit_cloudflare_record", { domain: "example.com", record_id: "abc", proxied: false }, "porkbun: change Cloudflare record abc of example.com to proxied false"],
    ["delete_cloudflare_record", { domain: "example.com", record_id: "abc", dry_run: true }, "porkbun: DRY RUN, nothing is changed: delete Cloudflare record abc from example.com"],
  ] as const)("%s %j", (tool, args, expected) => {
    expect(shown(on, tool, args)).toBe(expected);
  });

  it("never carries a secret: an authorization code, a verification code, a webhook's path or query", () => {
    const secrets = ["EPP-SECRET-1", "482913", "s3cr3t", "abc123", "t0ken"];
    const lines = [
      shown(on, "update_transfer_auth_code", { domain: "example.com", auth_code: "EPP-SECRET-1" }),
      shown(on, "confirm_phone_verification", { code: "482913" }),
      shown(on, "confirm_email_verification", { code: "482913" }),
      shown(on, "update_webhook", { id: 7, url: "https://hooks.example.com/abc123?token=s3cr3t" }),
      shown(on, "create_url_forward", { domain: "example.com", location: "https://dest.example.net/abc123?key=t0ken", type: "temporary", includePath: "no", wildcard: "no" }),
    ];
    for (const line of lines) for (const secret of secrets) expect(line).not.toContain(secret);
    expect(lines[0]).toBe("porkbun: replace the authorization code of the inbound transfer of example.com (the code is not shown) and re-queue it");
  });

  it("cuts a long value where it stands and says so, so the domain stays in the line", () => {
    const dkim = `v=DKIM1; k=rsa; p=${"A".repeat(500)}`;
    const line = shown(on, "create_dns_record", { domain: "example.com", type: "TXT", name: "s1._domainkey", content: dkim });
    expect(line).toContain(CUT);
    expect(line.endsWith("to example.com")).toBe(true);
    expect(line.length).toBeLessThanOrEqual(LINE_MAX);
    expect(line).not.toContain("A".repeat(150));
  });

  it("cuts the whole line with the marker, never silently, when many values add up past the limit", () => {
    const nameservers = Array.from({ length: 13 }, (_, i) => `ns${String(i + 1)}.a-rather-long-nameserver-hostname.example.net`);
    const line = shown(on, "update_nameservers", { domain: "example.com", nameservers });
    expect(line.length).toBeLessThanOrEqual(LINE_MAX);
    expect(line.endsWith(CUT)).toBe(true);
  });

  it("keeps a line to one line, whatever the arguments hold", () => {
    const line = shown(on, "create_dns_record", { domain: "example.com", type: "TXT", content: "first\nsecond\u2028third\u202e" });
    expect(line).not.toMatch(/[\r\n\u2028\u202e]/);
  });
});

describe("through the server", () => {
  /** The tools as a client lists them, with the kit's own default for who confirms (the client). */
  const listed = async (policy: ToolPolicy) => {
    const deps = buildDeps({});
    const server = new McpServer({ name: "porkbun", version: "test" });
    registerAll(guard(server, { service: "porkbun", policy, log: () => undefined }), deps, policy);
    const client = await connectInMemory(server);
    return new Map((await client.listTools()).tools.map((t) => [t.name, t._meta]));
  };

  it("carries the client's confirmation mark on every write when on, and on none when off; money has it either way, reads never", async () => {
    const [withOff, withOn] = [await listed(off), await listed(on)];
    for (const name of CLASSIFIED.write) {
      expect(withOff.get(name)?.[REQUIRES_USER_META], `${name} off`).toBeUndefined();
      expect(withOff.get(name)?.[ACCESS_META], `${name} off`).toBe("write");
      expect(withOn.get(name)?.[REQUIRES_USER_META], `${name} on`).toBe(true);
      expect(withOn.get(name)?.[ACCESS_META], `${name} on`).toBe("write");
    }
    for (const name of CLASSIFIED.money) {
      expect(withOff.get(name)?.[REQUIRES_USER_META], `${name} off`).toBe(true);
      expect(withOn.get(name)?.[REQUIRES_USER_META], `${name} on`).toBe(true);
    }
    for (const name of names.filter((n) => off[n]?.access === "read")) {
      expect(withOff.get(name)?.[REQUIRES_USER_META], `${name} off`).toBeUndefined();
      expect(withOn.get(name)?.[REQUIRES_USER_META], `${name} on`).toBeUndefined();
    }
  });

  it("asks the user, with the line, before a write runs, and sends nothing on a no; a read is never asked", async () => {
    const sent = stubFetch(() => json({ status: "SUCCESS" }));
    const refused = await connect({ ...keyFiles(), PORKBUN_CONFIRM_WRITES: "on" }, undefined, () => false);
    const no = await refused.call("delete_dns_record", { domain: "example.com", record_id: "123" });
    expect(no.isError).toBe(true);
    expect(refused.asked).toEqual(["porkbun: delete DNS record 123 from example.com"]);
    expect(sent).toHaveLength(0);

    const allowed = await connect({ ...keyFiles(), PORKBUN_CONFIRM_WRITES: "true" });
    const yes = await allowed.call("delete_dns_record", { domain: "example.com", record_id: "123" });
    expect(yes.isError).toBe(false);
    expect(sent).toHaveLength(1);
    await allowed.call("list_dns_records", { domain: "example.com" });
    expect(allowed.asked).toEqual(["porkbun: delete DNS record 123 from example.com"]);
  });

  it("does not ask before a write when off, as before", async () => {
    stubFetch(() => json({ status: "SUCCESS" }));
    const { call, asked } = await connect({ ...keyFiles(), PORKBUN_CONFIRM_WRITES: "off" });
    expect((await call("delete_dns_record", { domain: "example.com", record_id: "123" })).isError).toBe(false);
    expect(asked).toEqual([]);
  });

  it("still asks before money with the switch off", async () => {
    stubFetch(() => json({ status: "SUCCESS" }));
    const { call, asked } = await connect({ ...keyFiles(), PORKBUN_CONFIRM_WRITES: "off" });
    await call("update_auto_renew", { domain: "example.com", status: "on" });
    expect(asked).toEqual(["porkbun: turn auto-renew ON for example.com: Porkbun charges account credit at every expiry"]);
  });
});

describe("routing: only the writes that decide where a domain, its web and its mail go", () => {
  const routing = policyFor(catalog, { confirmWrites: "routing" });
  const confirmedNames = names.filter((name) => routing[name]?.access === "write" && needsPerson(routing[name] as ToolRule));

  it("keeps its list in WRITE, once each, and the policy test stops the server on a stray name", () => {
    expect(CLASSIFIED.routing.length).toBe(22);
    expect(policyGaps(catalog)).toEqual([]);
    expect(policyGaps(catalog, [...CLASSIFIED.routing, "register_domain"])).toEqual(["in ROUTING but not in WRITE: register_domain"]);
    expect(policyGaps(catalog, [...CLASSIFIED.routing, "update_nameservers"])).toEqual(["named twice in ROUTING: update_nameservers"]);
  });

  it("confirms exactly the routing writes, each with its own line, still writes", () => {
    expect([...confirmedNames].sort()).toEqual([...CLASSIFIED.routing].sort());
    for (const name of CLASSIFIED.routing) expect(shown(routing, name, { domain: "example.com" }).length, name).toBeGreaterThan("porkbun: ".length + 8);
  });

  it("leaves hosting, webhooks, verification codes, transfer preparation and Cloudflare proxy and zone settings unconfirmed", () => {
    const left = CLASSIFIED.write.filter((name) => !CLASSIFIED.routing.includes(name));
    expect(left).toEqual(
      expect.arrayContaining(["deploy_site", "delete_hosting", "update_webhook", "send_phone_verification_code", "prepare_transfer", "update_transfer_auth_code", "set_cloudflare_proxy", "set_cloudflare_zone_settings"]),
    );
    for (const name of left) expect(routing[name], name).toEqual({ access: "write" });
  });

  it("changes nothing for reads and money", () => {
    for (const name of CLASSIFIED.money) expect(routing[name]?.access, name).toBe("money");
    for (const name of names.filter((n) => off[n]?.access === "read")) expect(routing[name], name).toEqual({ access: "read" });
  });

  it("marks the routing writes for the client, and no other write", async () => {
    const deps = buildDeps({});
    const server = new McpServer({ name: "porkbun", version: "test" });
    registerAll(guard(server, { service: "porkbun", policy: routing, log: () => undefined }), deps, routing);
    const client = await connectInMemory(server);
    const marked = (await client.listTools()).tools.filter((t) => t._meta?.[ACCESS_META] === "write" && t._meta?.[REQUIRES_USER_META] === true).map((t) => t.name);
    expect(marked.sort()).toEqual([...CLASSIFIED.routing].sort());
  });
});

describe("PORKBUN_FREE_RECORD_TYPES", () => {
  it.each([
    [undefined, []],
    ["", []],
    ["  ", []],
    ["A", ["A"]],
    ["a, aaaa ,Cname", ["A", "AAAA", "CNAME"]],
    ["A,A,a", ["A"]],
  ] as const)("reads %j as %j", (value, expected) => {
    expect(freeRecordTypesFrom(value === undefined ? {} : { [FREE_RECORD_TYPES_VARIABLE]: value })).toEqual(expected);
  });

  it.each(["A,PTR", "SPF", "A,,AAAA", "A;AAAA", "all", "*", "A AAAA"])("stops the server at start on %j, naming the variable and the types", (value) => {
    expect(() => freeRecordTypesFrom({ [FREE_RECORD_TYPES_VARIABLE]: value })).toThrow(/^PORKBUN_FREE_RECORD_TYPES ".*" names .*, not a record type: use a comma list of A, AAAA, CNAME, MX/);
  });

  it("accepts exactly the types the vendor's create_dns_record takes", () => {
    const type = catalog.find((t) => t.name === "create_dns_record")?.inputSchema["type"] as unknown as { options?: readonly string[] } | undefined;
    expect(type?.options).toEqual(RECORD_TYPES);
  });

  it("is checked even where it has no effect, so a typo cannot hide behind a setting that is off", async () => {
    await expect(connect({ ...keyFiles(), PORKBUN_FREE_RECORD_TYPES: "A,PTR" })).rejects.toThrow(/PORKBUN_FREE_RECORD_TYPES/);
  });
});

describe("free record types, through the server", () => {
  const ZONE = [
    { id: "1", name: "www.example.com", type: "A", content: "203.0.113.10", ttl: "600" },
    { id: "2", name: "example.com", type: "MX", content: "mail.example.net", ttl: "600", prio: "10" },
    { id: "3", name: "app.example.com", type: "CNAME", content: "example.com", ttl: "600" },
  ];
  /** The zone answers the read, anything else is a success; `retrieve` can be made to fail or answer another zone. */
  const serve = (retrieve: () => Response = () => json({ status: "SUCCESS", records: ZONE })) =>
    stubFetch((url) => (url.includes("/dns/retrieve/") ? retrieve() : json({ status: "SUCCESS" })));
  const env = (confirm: string, types = "A,AAAA,CNAME") => ({ ...keyFiles(), PORKBUN_CONFIRM_WRITES: confirm, PORKBUN_FREE_RECORD_TYPES: types });

  it.each(["routing", "true"])("with %s: a record of a free type is created unasked, any other type asks", async (mode) => {
    const sent = serve();
    const { call, asked } = await connect(env(mode));
    expect((await call("create_dns_record", { domain: "example.com", type: "A", name: "www", content: "203.0.113.10" })).isError).toBe(false);
    expect((await call("create_dns_record", { domain: "example.com", type: "CNAME", name: "x", content: "example.com" })).isError).toBe(false);
    expect(asked).toEqual([]);
    expect(sent.some((s) => s.url.includes("/dns/create/"))).toBe(true);
    await call("create_dns_record", { domain: "example.com", type: "MX", content: "mail.example.net", prio: 10 });
    expect(asked).toEqual(['porkbun: add the DNS record MX example.com with content "mail.example.net", priority 10 to example.com']);
  });

  it("applies to Cloudflare creates the same way, and never to a Cloudflare edit or delete", async () => {
    serve();
    const { call, asked } = await connect(env("routing"));
    await call("create_cloudflare_record", { domain: "example.com", type: "A", name: "www", content: "203.0.113.10" });
    expect(asked).toEqual([]);
    await call("create_cloudflare_record", { domain: "example.com", type: "TXT", name: "@", content: "hello" });
    await call("edit_cloudflare_record", { domain: "example.com", record_id: "abc", type: "A", content: "203.0.113.11" });
    await call("delete_cloudflare_record", { domain: "example.com", record_id: "abc" });
    expect(asked).toHaveLength(3);
  });

  it("an update or delete is unasked only when the record is of a free type now, and an update when it stays one", async () => {
    const sent = serve();
    const { call, asked } = await connect(env("routing"));
    await call("update_dns_record", { domain: "example.com", record_id: "1", content: "203.0.113.20" });
    await call("update_dns_record", { domain: "example.com", record_id: "1", type: "AAAA", content: "2001:db8::1" });
    await call("delete_dns_record", { domain: "example.com", record_id: "3" });
    expect(asked).toEqual([]);
    expect(sent.filter((s) => s.url.includes("/dns/retrieve/"))).toHaveLength(3);
    expect(sent.filter((s) => s.url.includes("/dns/edit/") || s.url.includes("/dns/delete/"))).toHaveLength(3);

    await call("update_dns_record", { domain: "example.com", record_id: "1", type: "MX", content: "mail.example.net", prio: 10 });
    await call("update_dns_record", { domain: "example.com", record_id: "2", ttl: 300 });
    await call("delete_dns_record", { domain: "example.com", record_id: "2" });
    expect(asked).toEqual([
      'porkbun: change DNS record 1 of example.com to type MX, content "mail.example.net", priority 10',
      "porkbun: change DNS record 2 of example.com to ttl 300",
      "porkbun: delete DNS record 2 from example.com",
    ]);
  });

  it("asks when the record is not found, when the lookup fails, and when the record has no usable id", async () => {
    serve();
    const missing = await connect(env("routing"));
    await missing.call("delete_dns_record", { domain: "example.com", record_id: "99" });
    expect(missing.asked).toEqual(["porkbun: delete DNS record 99 from example.com"]);

    serve(() => json({ status: "ERROR", message: "no" }, 500));
    const failing = await connect(env("routing"));
    await failing.call("update_dns_record", { domain: "example.com", record_id: "1", ttl: 300 });
    expect(failing.asked).toEqual(["porkbun: change DNS record 1 of example.com to ttl 300"]);

    serve(() => json({ status: "SUCCESS", records: "not a list" }));
    const odd = await connect(env("routing"));
    await odd.call("delete_dns_record", { domain: "example.com", record_id: "1" });
    expect(odd.asked).toHaveLength(1);
  });

  it("asks for a dry run exactly as for the real call", async () => {
    serve();
    const { call, asked } = await connect(env("routing"));
    await call("create_dns_record", { domain: "example.com", type: "A", content: "203.0.113.10", dry_run: true });
    expect(asked).toEqual([]);
    await call("create_dns_record", { domain: "example.com", type: "MX", content: "mail.example.net", prio: 10, dry_run: true });
    expect(asked).toHaveLength(1);
  });

  it("with routing, a write outside the routing set stays unasked, and with true it asks, whatever the types", async () => {
    serve();
    const routing = await connect(env("routing"));
    await routing.call("delete_hosting_file", { domain: "example.com", path: "old" });
    expect(routing.asked).toEqual([]);
    const all = await connect(env("true"));
    await all.call("delete_hosting_file", { domain: "example.com", path: "old" });
    expect(all.asked).toHaveLength(1);
  });

  it("does nothing where writes are not confirmed, and without a list every record write asks, as before", async () => {
    serve();
    const off = await connect(env("off"));
    await off.call("create_dns_record", { domain: "example.com", type: "MX", content: "mail.example.net", prio: 10 });
    expect(off.asked).toEqual([]);
    const none = await connect({ ...keyFiles(), PORKBUN_CONFIRM_WRITES: "routing" });
    await none.call("create_dns_record", { domain: "example.com", type: "A", content: "203.0.113.10" });
    await none.call("delete_dns_record", { domain: "example.com", record_id: "1" });
    expect(none.asked).toHaveLength(2);
  });

  it("says in the tool's description when the server asks, and still marks it for the client", async () => {
    serve();
    const { client } = await connect(env("routing"), { maxAccess: "money", confirm: "client" });
    const tools = (await client.listTools()).tools;
    const create = tools.find((t) => t.name === "create_dns_record");
    expect(create?.description).toContain("the client asks the user to approve each call unless its record type is one of A, AAAA, CNAME.");
    expect(create?._meta?.[REQUIRES_USER_META]).toBe(true);
    expect(tools.find((t) => t.name === "delete_dns_record")?.description).toContain("each call unless the record is, and stays, one of A, AAAA, CNAME.");
    expect(tools.find((t) => t.name === "edit_cloudflare_record")?.description).toContain("approve each call.");
  });

  it("never touches money: the same lines and class under every setting", async () => {
    for (const mode of ["routing", "true", "false"]) {
      const policy = policyFor(catalog, { confirmWrites: mode === "routing" ? "routing" : mode === "true", freeRecordTypes: [...RECORD_TYPES] });
      for (const name of CLASSIFIED.money) expect(policy[name]?.access, `${name} ${mode}`).toBe("money");
    }
  });
});

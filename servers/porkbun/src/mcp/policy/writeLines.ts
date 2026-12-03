import type { ToolArgs } from "@foreverworks/mcp-kit";

import { domainOf } from "./lines.js";

/**
 * The one line a user confirms for a `write` tool, when PORKBUN_CONFIRM_WRITES
 * is on (src/mcp/confirmWrites.ts). Like the money lines (policy/lines.ts) they
 * read the arguments the vendor's tool validated, never throw, and never carry a
 * secret: an authorization code, a verification code or a file's bytes is named,
 * never shown. A long value is cut with `[cut]` where it stands, so the domain,
 * which comes with every line, is never the part that falls off the end; the
 * kit cuts anything past 300 characters, so the whole line is held under that
 * here, with the same marker.
 */

/** The most a line may hold: the kit's own limit (packages/mcp-kit, policy.ts, Confirmation). */
export const LINE_MAX = 300;

/** What the kit puts before every line it shows (the service's name, then a colon), which counts against LINE_MAX. */
const SERVICE_PREFIX = "porkbun: ";

/** What stands where a value was cut. */
export const CUT = "[cut]";

/** The most one value (a record's content, a URL) may take of a line. */
const VALUE_MAX = 100;

/** `text` itself when it fits `max` characters, else its start and the marker. */
export const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - CUT.length))}${CUT}`);

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined);

/** A value as the user reads it: on one line, quoted so a space or an empty edge shows, cut when long. */
const quoted = (value: string): string => JSON.stringify(clip(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " "), VALUE_MAX));

const count = (n: number, one: string, many: string): string => `${String(n)} ${n === 1 ? one : many}`;

const list = (value: unknown): readonly string[] => (Array.isArray(value) ? value.map((item) => String(item).trim()).filter((item) => item.length > 0) : []);

/** A number or numeric string as it was given. */
const numeral = (value: unknown): string | undefined => (typeof value === "number" || (typeof value === "string" && value.trim().length > 0) ? String(value).trim() : undefined);

/** A name under a domain: the apex for nothing, `@` or the domain itself, else the label before the domain. */
const hostOf = (name: unknown, args: ToolArgs): string => {
  const domain = domainOf(args);
  const label = text(name)?.toLowerCase();
  if (label === undefined || label === "@" || label === domain) return domain;
  return label.endsWith(`.${domain}`) ? label : `${label}.${domain}`;
};

const idOf = (value: unknown): string => numeral(value) ?? "(no id given)";

const recordType = (value: unknown): string => text(value)?.toUpperCase() ?? "(no type given)";

/** What a rehearsal says first: the vendor validates and answers, and nothing at Porkbun changes. */
const rehearsal = (args: ToolArgs): string => (args["dry_run"] === true ? "DRY RUN, nothing is changed: " : "");

/** The parts of an edit that were given, as `field value` pairs. */
const given = (pairs: readonly (readonly [string, string | undefined])[]): string => {
  const parts = pairs.flatMap(([field, value]) => (value === undefined ? [] : [`${field} ${value}`]));
  return parts.length === 0 ? "no fields (nothing to change)" : parts.join(", ");
};

/** A mailbox-style address: whole, or the part before the @ on the domain. */
const addressOn = (args: ToolArgs): string => {
  const address = text(args["address"]);
  if (address === undefined) return `(no address given) on ${domainOf(args)}`;
  return address.includes("@") ? address : `${address}@${domainOf(args)}`;
};

/** A URL as far as it is safe to show: where it goes, never its path or query, which may hold a token. */
const originOf = (value: unknown): string | undefined => {
  const raw = text(value);
  if (raw === undefined) return undefined;
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}/ (path and query not shown)`;
  } catch {
    return "(a value that is not a URL)";
  }
};

/** Where each file goes on the hosting and, when it comes from a path, where from: up to three, then how many more. */
const pathsOf = (files: unknown): string => {
  const shownFiles = (Array.isArray(files) ? files : []).flatMap((file) => {
    const given = typeof file === "object" && file !== null ? (file as Readonly<Record<string, unknown>>) : {};
    const path = text(given["path"]);
    if (path === undefined) return [];
    const source = text(given["local_path"]);
    return [source === undefined ? quoted(path) : `${quoted(path)} from ${quoted(source)}`];
  });
  const total = Array.isArray(files) ? files.length : 0;
  const first = shownFiles.slice(0, 3);
  return total > first.length ? `${first.join(", ")} and ${String(total - first.length)} more` : first.join(", ");
};

/** The file an import or upload argument names: its path, or that its bytes came inline. */
const fileOf = (value: unknown): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const path = text((value as Readonly<Record<string, unknown>>)["path"]);
  return path === undefined ? "sent inline" : quoted(path);
};

/** What a record import takes its records from. */
const importSource = (args: ToolArgs): string => {
  const records = args["records"];
  if (Array.isArray(records)) return count(records.length, "record", "records");
  const file = fileOf(args["records_file"]);
  if (file !== undefined) return `the records in the file ${file}`;
  const zone = fileOf(args["zone_file"]);
  if (zone !== undefined) return `the records in the zone file ${zone}`;
  return "the records a live scan of the domain finds";
};

/** A structured record value (SRV, CAA ...) as JSON, cut when long. */
const dataOf = (value: unknown): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return clip(JSON.stringify(value), VALUE_MAX);
  } catch {
    return "(unreadable)";
  }
};

/** What a Cloudflare record holds: its content, else its structured data. */
const cloudflareValue = (a: ToolArgs): string | undefined =>
  text(a["content"]) !== undefined ? `content ${quoted(text(a["content"]) ?? "")}` : dataOf(a["data"]) === undefined ? undefined : `data ${dataOf(a["data"])}`;

/** The Cloudflare zone settings that were given. */
const zoneSettings = (args: ToolArgs): string =>
  given(["ssl", "always_use_https", "automatic_https_rewrites", "min_tls_version", "development_mode", "cache_level"].map((field) => [field, text(args[field])] as const));

/** Webhook fields that were given; the endpoint's address shows where it goes, not its path. */
const webhookChange = (args: ToolArgs): string => {
  const events = list(args["events"]);
  return given([
    ["url", originOf(args["url"])],
    ["events", events.length === 0 ? undefined : events.join(", ")],
    ["status", text(args["status"])],
  ]);
};

/** The exact line for each write tool that has one; every other write gets `genericLine`. */
const LINES: Readonly<Record<string, (args: ToolArgs) => string>> = {
  // DNS at Porkbun.
  create_dns_record: (a) =>
    `add the DNS record ${recordType(a["type"])} ${hostOf(a["name"], a)} with content ${quoted(text(a["content"]) ?? "")}` +
    `${numeral(a["ttl"]) === undefined ? "" : `, ttl ${numeral(a["ttl"])}`}${numeral(a["prio"]) === undefined ? "" : `, priority ${numeral(a["prio"])}`} to ${domainOf(a)}`,
  update_dns_record: (a) =>
    `change DNS record ${idOf(a["record_id"])} of ${domainOf(a)} to ${given([
      ["type", text(a["type"])?.toUpperCase()],
      ["name", text(a["name"]) === undefined ? undefined : hostOf(a["name"], a)],
      ["content", text(a["content"]) === undefined ? undefined : quoted(text(a["content"]) ?? "")],
      ["ttl", numeral(a["ttl"])],
      ["priority", numeral(a["prio"])],
    ])}`,
  delete_dns_record: (a) => `delete DNS record ${idOf(a["record_id"])} from ${domainOf(a)}`,
  import_dns_records: (a) => `add ${importSource(a)} to the DNS zone of ${domainOf(a)}`,
  restore_dns_zone: (a) =>
    `restore the DNS zone of ${domainOf(a)} to restore point ${idOf(a["snapshot_id"])}` +
    (a["prune"] === true ? ", and DELETE every record added since" : ", adding back what is missing and deleting nothing"),
  update_nameservers: (a) => {
    const servers = list(a["nameservers"]);
    return `set the nameservers of ${domainOf(a)} to ${servers.length === 0 ? "(none given)" : servers.join(", ")}`;
  },

  // DNSSEC and glue records at the registry.
  create_dnssec_record: (a) =>
    `add a DS record to ${domainOf(a)} at the registry` +
    (text(a["dnskey"]) !== undefined
      ? ", computed from the DNSKEY given"
      : `: key tag ${numeral(a["keyTag"]) ?? "(none)"}, algorithm ${numeral(a["alg"]) ?? "(none)"}, digest type ${numeral(a["digestType"]) ?? "(none)"}` +
        (text(a["digest"]) === undefined ? "" : `, digest ${quoted(text(a["digest"]) ?? "")}`)),
  delete_dnssec_record: (a) => `delete the DS record with key tag ${numeral(a["keyTag"]) ?? "(none given)"} from ${domainOf(a)} at the registry`,
  create_glue_record: (a) => `add the glue record ${hostOf(a["subdomain"], a)} with addresses ${list(a["ips"]).join(", ") || "(none given)"} at the registry`,
  update_glue_record: (a) => `set the addresses of the glue record ${hostOf(a["subdomain"], a)} to ${list(a["ips"]).join(", ") || "(none given)"} at the registry`,
  delete_glue_record: (a) => `delete the glue record ${hostOf(a["subdomain"], a)} at the registry`,

  // Forwards.
  create_url_forward: (a) =>
    `forward ${hostOf(a["subdomain"], a)} to ${originOf(a["location"]) ?? "(no destination given)"} as ${text(a["redirect_type"]) ?? text(a["type"]) ?? "temporary"}` +
    `, path ${a["includePath"] === "yes" ? "kept" : "dropped"}, sub-subdomains ${a["wildcard"] === "yes" ? "forwarded too" : "not forwarded"}`,
  delete_url_forward: (a) => `delete URL forward ${idOf(a["record_id"])} of ${domainOf(a)}`,
  create_email_forward: (a) =>
    `forward email sent to ${addressOn(a)} to ${text(a["forward_to"]) ?? "(no recipient given)"}` +
    (a["confirm_dns_changes"] === true ? "; REPLACES the domain's other MX records and rewrites its SPF" : ""),
  delete_email_forward: (a) => `stop forwarding email sent to ${addressOn(a)} to ${text(a["forward_to"]) ?? "(no recipient given)"}`,

  // Transfers: the zone of a held one, and the code going in.
  prepare_transfer: (a) => `create the Porkbun DNS zone of ${domainOf(a)}, whose inbound transfer is held`,
  update_transfer_auth_code: (a) => `replace the authorization code of the inbound transfer of ${domainOf(a)} (the code is not shown) and re-queue it`,

  // Hosting.
  deploy_site: (a) => `upload ${count(Array.isArray(a["files"]) ? a["files"].length : 0, "file", "files")} to the hosting of ${domainOf(a)}, replacing any file at the same path: ${pathsOf(a["files"]) || "(none named)"}`,
  delete_hosting_file: (a) => `delete ${quoted(text(a["path"]) ?? "(no path given)")} from the hosting of ${domainOf(a)}${a["recursive"] === true ? ", with everything in it" : ""}`,
  make_hosting_dir: (a) => `create the directory ${quoted(text(a["path"]) ?? "(no path given)")} on the hosting of ${domainOf(a)}`,
  delete_wp_credentials: (a) =>
    `revoke ${
      a["all"] === true ? "EVERY WordPress application password" : text(a["uuid"]) !== undefined ? `the WordPress application password ${quoted(text(a["uuid"]) ?? "")}` : "WordPress application passwords"
    } on ${domainOf(a)}: whatever uses one stops signing in`,
  delete_hosting: (a) => `cancel the static hosting of ${domainOf(a)}; Porkbun schedules its teardown, and a later re-provision is charged`,

  // Verification codes: the code is the user's to read out, never part of a line.
  send_phone_verification_code: (a) => `send a verification code to the phone number on the account${text(a["channel"]) === undefined ? "" : ` by ${text(a["channel"])}`}`,
  confirm_phone_verification: () => "confirm the account's phone number with the code given (the code is not shown)",
  send_email_verification_code: () => "send a verification code to the email address on the account",
  confirm_email_verification: () => "confirm the account's email address with the code given (the code is not shown)",

  // Webhooks.
  update_webhook: (a) => `change webhook ${idOf(a["id"])}: ${webhookChange(a)}`,
  test_webhook: (a) => `send a test event to webhook ${idOf(a["id"])}`,
  resend_webhook: (a) => `re-queue past delivery ${idOf(a["id"])}`,
  delete_webhook: (a) => `delete webhook ${idOf(a["id"])}`,

  // Cloudflare, the customer's own zone.
  connect_domains_to_cloudflare: (a) => {
    const domains = list(a["domains"]).map((d) => d.toLowerCase());
    return `move the DNS of ${domains.length === 0 ? "(no domains given)" : domains.join(", ")} to Cloudflare: its records are copied and the registry nameservers repointed`;
  },
  retry_cloudflare_domain: (a) => `retry the move of ${domainOf(a)} to Cloudflare`,
  rollback_cloudflare_domain: (a) => `point the nameservers of ${domainOf(a)} back at Porkbun, undoing its move to Cloudflare`,
  disconnect_cloudflare: () => "remove the stored Cloudflare connection; reconnecting needs a browser authorization",
  set_cloudflare_proxy: (a) => {
    const records = list(a["records"]);
    return `turn the Cloudflare proxy ${a["enabled"] === true ? "ON" : "OFF"} for ${records.length === 0 ? "every proxiable record" : records.join(", ")} of ${domainOf(a)}`;
  },
  set_cloudflare_zone_settings: (a) => `change the Cloudflare zone settings of ${domainOf(a)}: ${zoneSettings(a)}`,
  create_cloudflare_record: (a) =>
    `add the Cloudflare record ${recordType(a["type"])} ${hostOf(a["name"], a)}${cloudflareValue(a) === undefined ? "" : ` with ${cloudflareValue(a)}`}` +
    `${numeral(a["ttl"]) === undefined ? "" : `, ttl ${numeral(a["ttl"])}`}${numeral(a["priority"]) === undefined ? "" : `, priority ${numeral(a["priority"])}`}` +
    `${a["proxied"] === true ? ", proxied" : ""}${text(a["comment"]) === undefined ? "" : `, comment ${quoted(text(a["comment"]) ?? "")}`} to ${domainOf(a)}`,
  edit_cloudflare_record: (a) =>
    `change Cloudflare record ${idOf(a["record_id"])} of ${domainOf(a)} to ${given([
      ["type", text(a["type"])?.toUpperCase()],
      ["name", text(a["name"]) === undefined ? undefined : hostOf(a["name"], a)],
      ["content", text(a["content"]) === undefined ? undefined : quoted(text(a["content"]) ?? "")],
      ["data", dataOf(a["data"])],
      ["ttl", numeral(a["ttl"])],
      ["priority", numeral(a["priority"])],
      ["proxied", typeof a["proxied"] === "boolean" ? String(a["proxied"]) : undefined],
      ["comment", text(a["comment"]) === undefined ? undefined : quoted(text(a["comment"]) ?? "")],
    ])}`,
  delete_cloudflare_record: (a) => `delete Cloudflare record ${idOf(a["record_id"])} from ${domainOf(a)}`,
};

/** The tool's name in words, for a write with no line of its own: `delete_foo_bar` is "delete foo bar". */
const wordsOf = (tool: string): string => tool.replaceAll("_", " ");

/**
 * What a write with no line of its own says: the tool in words, the domain,
 * and the arguments it was called with by name only, never by value, since a
 * value might be a secret. A new vendor tool lands here, readable, until it gets a line.
 */
export const genericLine = (tool: string, args: ToolArgs): string => {
  const names = Object.keys(args).filter((key) => key !== "domain" && key !== "dry_run" && args[key] !== undefined);
  return (
    `${wordsOf(tool)}${text(args["domain"]) === undefined ? "" : ` on ${domainOf(args)}`}` +
    (names.length === 0 ? "" : ` (arguments: ${names.join(", ")}; values not shown)`)
  );
};

/** The one line for a call to the write `tool`, under LINE_MAX characters, on one line. */
export const writeLine = (tool: string, args: ToolArgs): string => {
  let line: string;
  try {
    line = (LINES[tool] ?? ((a: ToolArgs) => genericLine(tool, a)))(args);
  } catch {
    line = genericLine(tool, args);
  }
  // The kit puts the server's name and ": " in front, and cuts what is past 300 without a word; this cut says so.
  return clip(`${rehearsal(args)}${line}`.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " "), LINE_MAX - SERVICE_PREFIX.length);
};

/** The tools with a line of their own, for the test that holds them to WRITE. */
export const LINED_WRITES: readonly string[] = Object.keys(LINES);

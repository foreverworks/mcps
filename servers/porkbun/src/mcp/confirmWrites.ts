import type { ToolPolicy } from "@foreverworks/mcp-kit";

import type { PorkbunPort } from "../app/ports.js";
import { type ConfirmWrites, policyFor } from "./policy.js";
import type { RecordTypeLookup } from "./policy/freeRecords.js";

/**
 * PORKBUN_CONFIRM_WRITES: whether the changes that are not money (DNS
 * records, nameservers, glue and DNSSEC records, forwards, hosting files,
 * webhooks, Cloudflare records, transfer preparation, verification codes) are
 * confirmed with the user, exactly as a purchase is (MCP_CONFIRM says how: the
 * client, the server by elicitation, or an approval service). Off by default:
 * a client that allows this server then runs them unasked, as before.
 *
 * - `true`: every write is confirmed.
 * - `routing`: only the writes that decide where a domain, its web traffic or
 *   its mail goes (nameservers, DNSSEC and glue records, forwards, DNS and
 *   Cloudflare records, and moving a zone to or from Cloudflare). Hosting
 *   files, deploy_site, webhooks, verification codes, transfer preparation and
 *   Cloudflare proxy and zone settings run unasked.
 *
 * PORKBUN_FREE_RECORD_TYPES (a comma list, `A,AAAA,CNAME`) lets records of
 * those types through unasked under `true` or `routing`: see policy/freeRecords.ts.
 *
 * It only ever adds a confirmation, and only to `write` tools. There is no
 * setting here that removes one from a `money` tool.
 */

export const CONFIRM_WRITES_VARIABLE = "PORKBUN_CONFIRM_WRITES";
export const FREE_RECORD_TYPES_VARIABLE = "PORKBUN_FREE_RECORD_TYPES";

const ON = ["true", "1", "on"] as const;
const OFF = ["false", "0", "off"] as const;
const ROUTING_VALUE = "routing";

/**
 * The setting from the environment: unset or blank is off; `true`, `1` and
 * `on` confirm every write, `routing` the routing ones, `false`, `0` and
 * `off` leave them off, in any case. Anything else (a typo that would
 * silently leave writes unconfirmed) throws, which stops the server at
 * startup with the accepted values.
 */
export const confirmWritesFrom = (env: NodeJS.ProcessEnv): ConfirmWrites => {
  const raw = env[CONFIRM_WRITES_VARIABLE]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return false;
  if ((ON as readonly string[]).includes(raw)) return true;
  if ((OFF as readonly string[]).includes(raw)) return false;
  if (raw === ROUTING_VALUE) return ROUTING_VALUE;
  throw new Error(`${CONFIRM_WRITES_VARIABLE} "${env[CONFIRM_WRITES_VARIABLE]?.trim()}" is not one of ${[...ON, ROUTING_VALUE, ...OFF].join(", ")} (or empty, which is off)`);
};

/** The record types the vendor's DNS tools take (the `type` enum of create_dns_record); a free type must be one. */
export const RECORD_TYPES: readonly string[] = ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "ALIAS", "SRV", "TLSA", "CAA", "SSHFP", "HTTPS", "SVCB"];

/**
 * PORKBUN_FREE_RECORD_TYPES from the environment: unset or blank is none; else
 * a comma list of record types, in any case, upper-cased and without repeats.
 * A name that is not a record type the vendor takes throws, which stops the
 * server at startup: a typo must not leave a type confirmed or, worse, let a
 * different one through.
 */
export const freeRecordTypesFrom = (env: NodeJS.ProcessEnv): readonly string[] => {
  const raw = env[FREE_RECORD_TYPES_VARIABLE]?.trim() ?? "";
  if (raw === "") return [];
  const types = raw.split(",").map((t) => t.trim().toUpperCase());
  const unknown = types.filter((t) => !RECORD_TYPES.includes(t));
  if (unknown.length > 0) {
    throw new Error(`${FREE_RECORD_TYPES_VARIABLE} "${raw}" names ${unknown.map((t) => `"${t}"`).join(", ")}, not a record type: use a comma list of ${RECORD_TYPES.join(", ")}`);
  }
  return [...new Set(types)];
};

/**
 * The type of a record by its id, read with the vendor's own list_dns_records
 * (the same read the zone export makes): undefined when the zone holds no such
 * record, a failure thrown. The confirmation of an update or a delete of a
 * free type uses it, and a call it cannot answer for is asked.
 */
export const recordTypeVia =
  (port: Pick<PorkbunPort, "run">): RecordTypeLookup =>
  async (domain, recordId) => {
    const listed = await port.run("list_dns_records", { domain });
    const records = typeof listed === "object" && listed !== null ? (listed as { readonly records?: unknown }).records : undefined;
    if (!Array.isArray(records)) return undefined;
    const found = records.find((r: unknown) => typeof r === "object" && r !== null && String((r as { readonly id?: unknown }).id) === recordId);
    const type = found === undefined ? undefined : (found as { readonly type?: unknown }).type;
    return typeof type === "string" ? type : undefined;
  };

/**
 * The full policy of the vendor's catalog under this environment, and how
 * writes are confirmed in it: the one place the settings reach the policy, so
 * the server (src/index.ts) and the tests (test/harness.ts) cannot differ.
 * Free record types count only where writes are confirmed.
 */
export const policyFromEnv = (
  port: Pick<PorkbunPort, "catalog" | "run">,
  env: NodeJS.ProcessEnv,
): { readonly policy: ToolPolicy; readonly confirmWrites: ConfirmWrites; readonly freeRecordTypes: readonly string[] } => {
  const confirmWrites = confirmWritesFrom(env);
  const freeRecordTypes = freeRecordTypesFrom(env);
  const options = confirmWrites === false ? { confirmWrites } : { confirmWrites, freeRecordTypes, recordType: recordTypeVia(port) };
  return { policy: policyFor(port.catalog, options), confirmWrites, freeRecordTypes };
};

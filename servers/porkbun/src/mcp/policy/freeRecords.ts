import type { ToolArgs } from "@foreverworks/mcp-kit";

/**
 * Record types a deployment lets through unconfirmed (PORKBUN_FREE_RECORD_TYPES,
 * src/mcp/confirmWrites.ts), for a write that is otherwise confirmed: a record
 * of a type that only points a name at an address, a name or a text is not a
 * decision about where the domain's mail or web traffic goes. It adds a
 * `confirmWhen` to the rule, so the call asks a person unless every record
 * type it touches is on the list; anything the server cannot tell asks.
 *
 * - create_dns_record, create_cloudflare_record: the `type` argument.
 * - update_dns_record, delete_dns_record: the type of the record as it is NOW
 *   (read with list_dns_records, by record_id) and, for an update, the type it
 *   would become. A lookup that fails or finds no such record asks.
 * - edit_cloudflare_record, delete_cloudflare_record: always ask; the record's
 *   type is not read for them.
 * - dry_run is not special: a rehearsal asks exactly as the real call does.
 */

/** The type of a record, by its id: undefined when the zone has no such record. A failure is thrown, which asks. */
export type RecordTypeLookup = (domain: string, recordId: string) => Promise<string | undefined>;

/** The tools a free type can let through, and the part of `confirmWhen` each one has. */
export const FREE_RECORD_TOOLS = ["create_dns_record", "create_cloudflare_record", "update_dns_record", "delete_dns_record"] as const;

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);

const typeIn = (types: readonly string[], type: string | undefined): boolean => type !== undefined && types.includes(type.toUpperCase());

/** The `confirmWhen` and its words, as a confirmed write's rule takes them (packages/mcp-kit policy.ts). */
type Condition = { readonly confirmWhen?: (args: ToolArgs) => boolean | Promise<boolean>; readonly confirmWhenText?: string };

/** What the rule needs for `tool` to ask only when a record type is not free; nothing when no type is free or the tool has no such case. */
export const freeRecordCondition = (tool: string, types: readonly string[], recordType: RecordTypeLookup | undefined): Condition => {
  if (types.length === 0) return {};
  const list = types.join(", ");
  switch (tool) {
    case "create_dns_record":
    case "create_cloudflare_record":
      return { confirmWhen: (args: ToolArgs) => !typeIn(types, text(args["type"])), confirmWhenText: `unless its record type is one of ${list}` };
    case "update_dns_record":
    case "delete_dns_record": {
      if (recordType === undefined) return {};
      return {
        confirmWhen: async (args: ToolArgs) => {
          const domain = text(args["domain"]);
          const id = typeof args["record_id"] === "number" ? String(args["record_id"]) : text(args["record_id"]);
          if (domain === undefined || id === undefined) return true;
          if (!typeIn(types, await recordType(domain, id))) return true;
          // An update that names a new type must stay inside the list too; one that names none keeps the type it has.
          const next = text(args["type"]);
          return tool === "update_dns_record" && next !== undefined && !typeIn(types, next);
        },
        confirmWhenText: `unless the record is, and stays, one of ${list}`,
      };
    }
    default:
      return {};
  }
};

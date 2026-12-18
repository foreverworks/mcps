import { summaryFrom } from "@foreverworks/mcp-kit";
import { z } from "zod";

import { fileIdFrom } from "../editors/domain/ids.js";

/**
 * The one line a person reads before access to a file changes (the policy's
 * `summary`): the account, the file, who gets what. The file is named by its
 * id, computed by the same reader the call uses; a permission change names the
 * permission, which the line cannot look up without calling Drive.
 */

const clip = (text: string, max: number): string => {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
};

const grantee = (a: { readonly type: string; readonly email_address: string; readonly domain: string; readonly discoverable: boolean }): string => {
  switch (a.type) {
    case "user":
    case "group":
      return `${a.type} ${clip(a.email_address, 120)}`;
    case "domain":
      return `everyone at ${clip(a.domain, 80)}${a.discoverable ? " (findable in search)" : ""}`;
    default:
      return `anyone with the link${a.discoverable ? " (findable in search)" : ""}`;
  }
};

export const shareFileLine = summaryFrom(
  z.object({
    account: z.string(),
    file_id: z.string(),
    type: z.enum(["user", "group", "domain", "anyone"]),
    role: z.string(),
    email_address: z.string().default(""),
    domain: z.string().default(""),
    discoverable: z.boolean().default(false),
    expiration_time: z.string().default(""),
    notify: z.boolean().default(false),
    transfer_ownership: z.boolean().default(false),
  }),
  (a) =>
    `share file ${fileIdFrom(a.file_id)} from account ${a.account} with ${grantee(a)} as ${a.role}` +
    `${a.expiration_time === "" ? "" : ` until ${clip(a.expiration_time, 40)}`}` +
    `${a.transfer_ownership ? ", transferring ownership" : ""}${a.notify ? ", with Drive's email" : ""}`,
);

export const updatePermissionLine = summaryFrom(
  z.object({
    account: z.string(),
    file_id: z.string(),
    permission_id: z.string(),
    role: z.string().default(""),
    expiration_time: z.string().default(""),
    remove_expiration: z.boolean().default(false),
    transfer_ownership: z.boolean().default(false),
  }),
  (a) => {
    const changes = [
      a.role === "" ? "" : `role ${a.role}`,
      a.expiration_time === "" ? "" : `expiry ${clip(a.expiration_time, 40)}`,
      a.remove_expiration ? "no expiry" : "",
      a.transfer_ownership ? "ownership transfer" : "",
    ].filter((part) => part !== "");
    return `change permission ${clip(a.permission_id, 60)} on file ${fileIdFrom(a.file_id)} from account ${a.account}: ${changes.length === 0 ? "no change" : changes.join(", ")}`;
  },
);

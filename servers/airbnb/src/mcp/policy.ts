import type { ToolPolicy } from "@foreverworks/mcp-kit";

/** Every tool, classified (packages/mcp-kit, policy.ts). Reading public pages changes nothing anywhere: nothing here books, messages or signs in. */
export const POLICY: ToolPolicy = {
  health: { access: "read" },
  search: { access: "read" },
  listing: { access: "read" },
};

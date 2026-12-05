import type { ToolPolicy } from "@foreverworks/mcp-kit";

/** Every tool, classified (packages/mcp-kit, policy.ts). Reading public registers and open data changes nothing anywhere. */
export const POLICY: ToolPolicy = {
  health: { access: "read" },
  company: { access: "read" },
  search_companies: { access: "read" },
  find_person: { access: "read" },
  financials: { access: "read" },
  vat_status: { access: "read" },
  find_caen: { access: "read" },
};

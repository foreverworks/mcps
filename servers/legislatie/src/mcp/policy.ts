import type { ToolPolicy } from "@foreverworks/mcp-kit";

/** Every tool, classified (packages/mcp-kit, policy.ts). Reading published legislation changes nothing anywhere. */
export const POLICY: ToolPolicy = {
  health: { access: "read" },
  codes: { access: "read" },
  search_acts: { access: "read" },
  act_outline: { access: "read" },
  read_articles: { access: "read" },
  read_points: { access: "read" },
  read_annex: { access: "read" },
  search_in_act: { access: "read" },
  export_act: { access: "read" },
};

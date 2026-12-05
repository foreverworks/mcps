import type { ToolPolicy } from "@foreverworks/mcp-kit";

/** Every tool, classified (packages/mcp-kit, policy.ts). Reading a published timetable and public alerts changes nothing anywhere. */
export const POLICY: ToolPolicy = {
  health: { access: "read" },
  find_station: { access: "read" },
  route: { access: "read" },
  station: { access: "read" },
  line: { access: "read" },
  departures: { access: "read" },
  alerts: { access: "read" },
};

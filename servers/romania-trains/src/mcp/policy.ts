import type { ToolPolicy } from "@foreverworks/mcp-kit";

/** Every tool, classified (packages/mcp-kit, policy.ts). Reading published timetables and a public map changes nothing anywhere. */
export const POLICY: ToolPolicy = {
  health: { access: "read" },
  operators: { access: "read" },
  find_station: { access: "read" },
  station_board: { access: "read" },
  journeys: { access: "read" },
  train: { access: "read" },
  live_trains: { access: "read" },
};

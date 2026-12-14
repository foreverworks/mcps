import type { ToolPolicy } from "@foreverworks/mcp-kit";

/**
 * Every tool, classified (packages/mcp-kit, policy.ts). Notes are not money
 * or law, so a write is a plain `write`. `import` is idempotent: the same
 * files twice change nothing the second time.
 */
export const POLICY: ToolPolicy = {
  get: { access: "read" },
  list: { access: "read" },
  search: { access: "read" },
  history: { access: "read" },
  export: { access: "read" },
  index: { access: "read" },
  changes: { access: "read" },
  put: { access: "write" },
  rename: { access: "write" },
  archive: { access: "write" },
  import: { access: "write", idempotent: true },
};

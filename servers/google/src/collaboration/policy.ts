import type { ToolPolicy } from "@foreverworks/mcp-kit";

import { shareFileLine, updatePermissionLine } from "./summaries.js";

/**
 * Collaboration's tools, classified (packages/mcp-kit policy.ts); merged into
 * the server's in src/mcp/policy.ts. Sharing is a write, like a sent mail: the
 * descriptions say it needs the user's explicit go, and share_file and
 * update_permission are marked `confirm`, so a deployment that sets MCP_CONFIRM
 * has the server ask a person with the file, the grantee and the role in one
 * line. Nothing here is money.
 */
export const COLLABORATION: ToolPolicy = {
  list_comments: { access: "read" },
  add_comment: { access: "write" },
  reply_to_comment: { access: "write" },
  edit_comment: { access: "write" },
  delete_comment: { access: "write" },
  list_permissions: { access: "read" },
  share_file: { access: "write", confirm: true, summary: shareFileLine },
  update_permission: { access: "write", confirm: true, summary: updatePermissionLine },
  remove_permission: { access: "write" },
  list_revisions: { access: "read" },
  // Writes only into the downloads folder; on Drive it reads.
  download_revision: { access: "read" },
  update_revision: { access: "write" },
};

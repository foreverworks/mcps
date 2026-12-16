import type { ToolPolicy } from "@foreverworks/mcp-kit";

import type { Access } from "../domain/access.js";
import { READ_TOOLS, toolsFor } from "../domain/tools.js";

/**
 * Every tool this server registers under an access, classified (packages/mcp-kit, policy.ts).
 *
 * - read: health (it never refreshes), and Atlassian's own tools that only
 *   read Jira and Confluence. They are the "read" ones in domain/tools.ts; the
 *   policy is built from that list, so a tool Atlassian adds is not offered
 *   until someone reads it and classifies it there.
 * - write: the two authorization tools register this server as a client of
 *   Atlassian's sign-in service and replace the grant; refresh_grant rotates
 *   it. And, only when the access is `write`, Atlassian's tools that create
 *   and change issues, pages and comments, so a client asks before each one.
 *   `executeDestructive` is "withhold": never registered, so it has no entry.
 *
 * Nothing here moves money.
 */
export const policyFor = (access: Access): ToolPolicy => ({
  health: { access: "read" },
  refresh_grant: { access: "write" },
  begin_authorization: { access: "write" },
  complete_authorization: { access: "write" },
  ...Object.fromEntries(toolsFor(access).map((name) => [name, { access: READ_TOOLS.includes(name) ? ("read" as const) : ("write" as const) }])),
});

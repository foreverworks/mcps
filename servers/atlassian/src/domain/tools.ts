import type { Access } from "./access.js";
import type { ToolSpec } from "./schema.js";

/**
 * Every Atlassian tool this server has read and decided about.
 *
 * - `read`: only reads Jira or Confluence; offered under its own name in both accesses.
 * - `write`: creates or changes something that appears under the signed-in
 *   person's name; offered only when ATLASSIAN_ACCESS is `write`.
 * - `withhold`: can delete (`executeDestructive`); never offered.
 *
 * A tool Atlassian adds is in none of the lists, so it is not offered until
 * someone reads it and decides here (mcp/policy.ts builds the policy from the
 * offered ones).
 */
export const UPSTREAM_TOOLS = {
  getAccessibleAtlassianResources: "read",
  atlassianUserInfo: "read",
  getConfluenceContent: "read",
  searchConfluence: "read",
  getJiraIssue: "read",
  listJiraIssueComments: "read",
  searchJiraIssuesUsingJql: "read",
  discover: "read",
  executeRead: "read",
  search: "read",
  createConfluenceContent: "write",
  updateConfluenceContent: "write",
  createJiraIssue: "write",
  editJiraIssue: "write",
  transitionJiraIssue: "write",
  addOrEditJiraIssueComment: "write",
  executeWrite: "write",
  executeDestructive: "withhold",
} as const satisfies Readonly<Record<string, "read" | "write" | "withhold">>;

type Kind = (typeof UPSTREAM_TOOLS)[keyof typeof UPSTREAM_TOOLS];

const namesWhere = (kind: Kind): readonly string[] => Object.entries(UPSTREAM_TOOLS).filter(([, k]) => k === kind).map(([name]) => name);

export const READ_TOOLS = namesWhere("read");
export const WRITE_TOOLS = namesWhere("write");

/** The tools Atlassian lists that this server never offers, whatever the access. */
export const WITHHELD_TOOLS = namesWhere("withhold");

/** Every tool this server has classified, in either kind. */
export const CLASSIFIED_TOOLS: readonly string[] = Object.keys(UPSTREAM_TOOLS);

/** The upstream tools offered under an access. */
export const toolsFor = (access: Access): readonly string[] => (access === "write" ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS);

/** What each forwarded tool is for, shown until Atlassian's own description has been listed. */
export const FALLBACK_LINES: Readonly<Record<string, string>> = {
  getAccessibleAtlassianResources: "List the Atlassian sites (and their cloudId) the signed-in person can reach. Most other tools need a cloudId from here.",
  atlassianUserInfo: "Say which Atlassian account the grant belongs to.",
  getConfluenceContent: "Read a Confluence page. It returns a summary unless its detail argument asks for more: read the detail values in the input schema Atlassian publishes.",
  searchConfluence: "Search Confluence pages.",
  getJiraIssue: "Read one Jira issue.",
  listJiraIssueComments: "List the comments on a Jira issue.",
  searchJiraIssuesUsingJql: "Find Jira issues with a JQL query.",
  discover: "Look up what Atlassian's generic read and write tools can do.",
  executeRead: "Run a read-only Atlassian operation that has no tool of its own.",
  search: "Search across Jira and Confluence with Rovo. Some calls can use the site's Rovo credits.",
  createConfluenceContent: "Create a Confluence page, in the signed-in person's name.",
  updateConfluenceContent: "Change a Confluence page, in the signed-in person's name.",
  createJiraIssue: "Create a Jira issue, in the signed-in person's name.",
  editJiraIssue: "Change the fields of a Jira issue, in the signed-in person's name.",
  transitionJiraIssue: "Move a Jira issue to another status, in the signed-in person's name.",
  addOrEditJiraIssueComment: "Add or change a comment on a Jira issue, in the signed-in person's name.",
  executeWrite: "Run an Atlassian operation that changes something and has no tool of its own, in the signed-in person's name.",
};

export type TourOfTools = {
  /** Listed upstream and offered here: callable. */
  readonly exposed: readonly string[];
  /** Listed upstream and read, but never offered: it can delete. */
  readonly withheld: readonly string[];
  /** Listed upstream and classified as writes, not offered because ATLASSIAN_ACCESS is read. */
  readonly needs_write_access: readonly string[];
  /** Listed upstream, not yet read by anyone here: hidden, until the code says what they are. */
  readonly hidden: readonly string[];
  /** Offered here, not listed upstream (renamed, retired, or not allowed by the grant's scopes). */
  readonly missing: readonly string[];
};

/** How the upstream's list and this server's classification compare, for an access. */
export const tourOf = (listed: readonly Pick<ToolSpec, "name">[], access: Access): TourOfTools => {
  const names = listed.map((t) => t.name);
  const offered = toolsFor(access);
  return {
    exposed: names.filter((n) => offered.includes(n)).sort(),
    withheld: names.filter((n) => WITHHELD_TOOLS.includes(n)).sort(),
    needs_write_access: names.filter((n) => WRITE_TOOLS.includes(n) && !offered.includes(n)).sort(),
    hidden: names.filter((n) => !CLASSIFIED_TOOLS.includes(n)).sort(),
    missing: offered.filter((n) => !names.includes(n)).sort(),
  };
};

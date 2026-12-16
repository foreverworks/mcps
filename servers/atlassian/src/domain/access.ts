/**
 * What this server may do with the Atlassian account, chosen once by
 * ATLASSIAN_ACCESS: `read` (the default) asks the person for read and search
 * permissions only and offers only tools that read; `write` also asks for the
 * write permissions and offers the tools that create and change things.
 * Atlassian's delete and manage permissions are never asked for.
 */
export type Access = "read" | "write";

export const ACCESS_VARIABLE = "ATLASSIAN_ACCESS";

/** The value of ATLASSIAN_ACCESS, or the plain failure that stops the process: a server that would ask for the wrong permissions must not start. */
export const parseAccess = (value: string | undefined): Access => {
  const wanted = value?.trim().toLowerCase();
  if (wanted === undefined || wanted === "") return "read";
  if (wanted === "read" || wanted === "write") return wanted;
  throw new Error(`${ACCESS_VARIABLE} "${value?.trim() ?? ""}" is not read or write`);
};

/** Who the grant is: Atlassian's identity scopes, and the one that makes it return a refresh token. */
const SIGN_IN_SCOPES = ["read:me", "read:account", "email", "offline_access"] as const;

/** What the read tools need, for Jira, Confluence and the cross-product search. */
const READ_SCOPES = ["read:jira:agent-interface", "search:jira:agent-interface", "read:confluence:agent-interface", "search:confluence:agent-interface", "search:rovo:agent-interface"] as const;

/** What the tools that create and change things also need. */
const WRITE_SCOPES = ["write:jira:agent-interface", "write:confluence:agent-interface"] as const;

/** The scopes a sign-in asks for under each access, in the order the consent page shows them. */
export const scopesFor = (access: Access): readonly string[] => [...SIGN_IN_SCOPES, ...READ_SCOPES, ...(access === "write" ? WRITE_SCOPES : [])];

/** The scopes the tools of an access check at Atlassian: a grant without one of them answers some tool with a refusal. */
const needed = (access: Access): readonly string[] => [...READ_SCOPES, ...(access === "write" ? WRITE_SCOPES : [])];

/**
 * The scopes `access` needs that a stored grant does not have, or none when the
 * grant does not say what it holds (the service did not return `scope`), since
 * a guess would be a false alarm.
 */
export const missingScopes = (access: Access, granted: string | undefined): readonly string[] => {
  if (granted === undefined || granted.trim() === "") return [];
  const held = new Set(granted.split(/[\s,]+/).filter((s) => s !== ""));
  return needed(access).filter((scope) => !held.has(scope));
};

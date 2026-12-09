import { callerIdentity, serve, type Served } from "@foreverworks/mcp-kit";
import type { McpServer } from "@modelcontextprotocol/server";

/**
 * The smallest MCP server worth signing in to: one tool that answers with the
 * identity the access token carried (subject, issuer, client, scopes, expiry),
 * so a person can see that their client signed in as them. It runs on
 * mcp-kit's `serve`, so every MCP_HTTP_* variable applies; OAuth mode is
 * MCP_HTTP_OAUTH_ISSUER and MCP_HTTP_OAUTH_RESOURCE.
 */

const INSTRUCTIONS =
  "A test server for OAuth sign-in. Its one tool, whoami, says who the access token this client signed in with belongs to. It reads and changes nothing else.";

export const registerWhoami = (server: McpServer): void => {
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description: "Says who this connection signed in as: the subject, issuer, client id, scopes and expiry of the access token it carries.",
      inputSchema: {},
    },
    async () => {
      const identity = callerIdentity();
      const text =
        identity === undefined
          ? "This connection carries no OAuth identity: the server runs without MCP_HTTP_OAUTH_ISSUER."
          : `Signed in as ${identity.subject}, through ${identity.issuer}${identity.clientId === undefined ? "" : ` with client ${identity.clientId}`}; the token ends at ${new Date(identity.expiresAt * 1000).toISOString()}.`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { identity: identity === undefined ? null : { ...identity, scopes: [...identity.scopes] } },
      };
    },
  );
};

export const WHOAMI_POLICY = { whoami: { access: "read" } } as const;

export const startWhoami = (version: string, env: NodeJS.ProcessEnv = process.env, log?: (line: string) => void): Promise<Served> =>
  serve({ name: "oauth-testbed-whoami", title: "OAuth test: who am I", version, instructions: INSTRUCTIONS, register: registerWhoami, policy: WHOAMI_POLICY, env, ...(log === undefined ? {} : { log }) });

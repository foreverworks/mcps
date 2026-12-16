/**
 * Live smoke test: drives the server as a real MCP client would.
 *
 *   npm run build -w @foreverworks/mcp-atlassian
 *   npx tsx scripts/smoke.ts
 *   MCP_URL=http://127.0.0.1:<port>/mcp MCP_TOKEN_FILE=<token file> npx tsx scripts/smoke.ts
 *
 * It needs no account for its first part: discovery against Atlassian's real server
 * (ATLASSIAN_MCP_URL, default https://mcp.atlassian.com/v2/mcp) must reach the 401,
 * the resource metadata, the authorization server's metadata and its registration
 * endpoint. Nothing is registered. Then, against the server it drives, `health`
 * and the tool list. With a grant held (run it against the running service that
 * holds one, with MCP_URL), it also reads which sites the grant reaches with
 * `getAccessibleAtlassianResources`, which changes nothing, and reads one issue
 * with `getJiraIssue` only when SMOKE_CLOUD_ID and SMOKE_ISSUE name it. It
 * never calls `begin_authorization` or `complete_authorization`: signing in is
 * a person's, and it never calls a tool that writes.
 */
import { connectSmoke, discoverOAuth, toolJson } from "@foreverworks/mcp-kit";

import { READ_TOOLS, WITHHELD_TOOLS, WRITE_TOOLS } from "../src/domain/tools.js";

const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`  ${ok ? "ok" : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

const main = async (): Promise<void> => {
  const upstream = process.env["ATLASSIAN_MCP_URL"]?.trim() || "https://mcp.atlassian.com/v2/mcp";
  const found = await discoverOAuth({
    resourceUrl: upstream,
    fail: (message) => {
      throw new Error(message);
    },
  });
  console.log("discovery:", JSON.stringify({ issuer: found.issuer, registration: found.registrationEndpoint !== undefined, scopes: found.serverScopes }));
  check(found.registrationEndpoint !== undefined, "the sign-in service offers dynamic registration");
  check(found.challengeMethods.includes("S256"), "it supports PKCE S256");
  check(found.serverScopes.includes("offline_access"), "it can grant offline_access (a refresh token)");

  const client = await connectSmoke({ name: "smoke" });
  const call = async (name: string, args: Record<string, unknown> = {}) => toolJson(await client.callTool({ name, arguments: args }));

  const { tools } = await client.listTools();
  console.log("tools:", tools.map((t) => t.name).join(", "));
  const names = tools.map((t) => t.name);
  check(["health", "refresh_grant", "begin_authorization", "complete_authorization", ...READ_TOOLS].every((n) => names.includes(n)), "every read tool is listed");
  check(!names.some((n) => WITHHELD_TOOLS.includes(n)), "no tool that can delete is offered");
  const writes = names.filter((n) => WRITE_TOOLS.includes(n));
  console.log(`  access: ${writes.length === 0 ? "read" : "write"}`);
  check(writes.length === 0 || writes.length === WRITE_TOOLS.length, "the write tools are offered together or not at all");

  const health = await call("health");
  console.log("health:", JSON.stringify(health));
  if (health.grant?.present === true) {
    check(health.ok === true, "the grant works, holds what the access needs, and Atlassian answers");
    console.log(`  tools Atlassian lists that nobody has classified here yet: ${JSON.stringify(health.tools?.hidden ?? [])}`);
    const sites = await call("getAccessibleAtlassianResources");
    check(sites.error === undefined, "getAccessibleAtlassianResources answers");
    const issue = process.env["SMOKE_ISSUE"]?.trim();
    const cloudId = process.env["SMOKE_CLOUD_ID"]?.trim();
    if (issue !== undefined && issue !== "" && cloudId !== undefined && cloudId !== "") {
      const read = await call("getJiraIssue", { cloudId, issueIdOrKey: issue });
      check(read.error === undefined, "getJiraIssue answers");
    }
  } else {
    console.log("  (no grant held here: the account part is skipped; run against a service that holds one)");
    check(health.ok === false && typeof health.next === "string", "health says how to sign in");
  }

  await client.close();
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  console.log("\nsmoke: every check passed");
};

main().catch((error: unknown) => {
  console.error("smoke failed:", error);
  process.exit(1);
});

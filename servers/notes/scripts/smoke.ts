/**
 * Live smoke test: drives the built server as a real MCP client would.
 *
 *   npm run build -w @foreverworks/mcp-notes
 *   NOTES_DATABASE_URL=... NOTES_CONFIG=<config.json> npx tsx scripts/smoke.ts
 *   MCP_URL=http://127.0.0.1:<port>/mcp MCP_TOKEN_FILE=<token file> npx tsx scripts/smoke.ts
 *
 * Read-only by default: list, then export of the first layer that list shows.
 * With SMOKE_LAYER set to a layer the client may write, it WRITES: it puts a
 * note named smoke-<time>.md, reads it back, changes it, shows that a stale
 * write is refused, searches for it, and archives it again.
 */
import { connectSmoke, getDefaultEnvironment, toolJson } from "@foreverworks/mcp-kit";

const notesEnv = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[0].startsWith("NOTES_") && entry[1] !== undefined),
);

const show = (label: string, value: unknown, max = 800): void => console.log(`\n${label}:`, JSON.stringify(value).slice(0, max));

const main = async (): Promise<void> => {
  const client = await connectSmoke({ env: { ...getDefaultEnvironment(), ...notesEnv } });
  const call = async (name: string, args: Record<string, unknown> = {}) => toolJson(await client.callTool({ name, arguments: args }));
  const { tools } = await client.listTools();
  console.log("tools:", tools.map((t) => t.name).join(", "));

  const listed = await call("list", { limit: 5 });
  show("list", listed);
  if (listed.error !== undefined) {
    await client.close();
    process.exit(1);
  }
  const first = listed.items?.[0]?.layer;
  if (typeof first === "string") show("export", await call("export", { layer: first, limit: 2 }), 600);

  const layer = process.env["SMOKE_LAYER"];
  if (layer !== undefined) {
    const path = `smoke-${Date.now()}.md`;
    show("put", await call("put", { layer, path, content: "---\nname: Smoke test\n---\nA smoke test note about kettles.\n", base_version: 0 }));
    show("get", await call("get", { layer, path }));
    show("put again", await call("put", { layer, path, content: "---\nname: Smoke test\n---\nA smoke test note about kettles, changed.\n", base_version: 1 }));
    show("stale put", (await call("put", { layer, path, content: "late", base_version: 1 })).error, 300);
    show("search", await call("search", { query: "kettles", layer }));
    show("history", await call("history", { layer, path }), 400);
    show("archive", await call("archive", { layer, path, base_version: 2 }));
  }
  await client.close();
};

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

import { connectInMemory, McpServer } from "@foreverworks/mcp-kit";
import { beforeAll, describe, expect, it } from "vitest";

import { registerReplica } from "../../../src/drive/mcp/controllers/replica.js";
import { buildReplica, depsFor } from "./fixture.js";

const call = async (deps: ReturnType<typeof depsFor>["deps"], name: string, args: Record<string, unknown>) => {
  const server = new McpServer({ name: "google", version: "test" });
  registerReplica(server, deps);
  const client = await connectInMemory(server);
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = result.content[0]?.text ?? "{}";
  return { isError: result.isError === true, body: text.startsWith("{") ? JSON.parse(text) : { text } };
};

let root: string;
beforeAll(async () => {
  root = (await buildReplica()).root;
});

describe("the replica tools as a client calls them", () => {
  it("answer with defaults filled in", async () => {
    const { deps } = depsFor(root);
    const tree = await call(deps, "drive_tree", { path: "Projects/Alpha", glob: ["*.pdf"] });
    expect(tree.isError).toBe(false);
    expect(tree.body.entries.map((e: { path: string }) => e.path)).toEqual(["report.pdf"]);
    const status = await call(deps, "drive_replica_status", {});
    expect(status.body.replica.sync_ok).toBe(true);
    const grep = await call(deps, "drive_grep", { pattern: "TODO: call", fixed_strings: true });
    expect(grep.body.matches).toHaveLength(1);
  });

  it("refuse arguments outside their bounds", async () => {
    const { deps } = depsFor(root);
    expect((await call(deps, "drive_tree", { depth: 101 })).isError).toBe(true);
    expect((await call(deps, "drive_grep", { pattern: "x", context: 11 })).isError).toBe(true);
    expect((await call(deps, "drive_read_many", { ids: ["x"], max_bytes: 2_000_001 })).isError).toBe(true);
  });

  it("turn a missing replica into a config error that names the variable", async () => {
    const { deps } = depsFor(root);
    const { replica: _gone, ...without } = deps;
    const result = await call(without, "drive_tree", {});
    expect(result.isError).toBe(true);
    expect(result.body.error.kind).toBe("config");
    expect(result.body.error.message).toContain("DRIVE_REPLICA_ROOT");
  });

  it("hand back a pack as a file", async () => {
    const { deps } = depsFor(root);
    const packed = await call(deps, "drive_pack", { ids: ["d-plan"], format: "tar" });
    expect(packed.isError).toBe(false);
    expect(packed.body.files_packed).toBe(1);
  });
});

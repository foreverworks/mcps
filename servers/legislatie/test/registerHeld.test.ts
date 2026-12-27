/**
 * The hosted server as a client sees it, through the kit's guard: the pack built from the fixtures (test/heldFixture.ts),
 * read by the Worker's own reader from a bucket in memory. No network.
 */
import { checkPolicy, connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";
import { describe, expect, it } from "vitest";

import { POLICY } from "../src/mcp/policy.js";
import { HELD_INSTRUCTIONS, registerHeld } from "../src/mcp/registerHeld.js";
import { ACTS, CHECKED, heldWorld, rowsOf } from "./heldFixture.js";

const connected = async (world = heldWorld()) => {
  const server = new McpServer({ name: "legislatie", version: "test" });
  registerHeld(guard(server, { service: "legislatie", policy: POLICY, log: () => undefined }), world.copy, world.documents);
  const client = await connectInMemory(server);
  const raw = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as unknown as { content: [{ text: string }]; structuredContent?: unknown; isError?: boolean };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => JSON.parse((await raw(name, args)).content[0].text);
  return { client, call, raw };
};

describe("the hosted tools", () => {
  it("say which acts are held, and how new the copy is", async () => {
    const s = await connected();
    expect(await s.call("health")).toMatchObject({ ok: true, acts: ACTS.length, consolidations: 9, checked_at: CHECKED, built_at: CHECKED, revision: "test" });
    const { codes, count } = await s.call("codes");
    expect(count).toBe(ACTS.length);
    expect(codes.find((c: { key: string }) => c.key === "cod-fiscal")).toMatchObject({ doc_id: 171282, consolidated_on: "2026-10-25", consolidations: 3, oldest: "2026-01-01" });
    // An act never consolidated has no consolidation date.
    expect(codes.find((c: { key: string }) => c.key === "decret-1212-2009").consolidated_on).toBeUndefined();
  });

  it("find an act by title, number, year and type, and say that only the acts held were searched", async () => {
    const s = await connected();
    const keys = async (args: Record<string, unknown>): Promise<string[]> => (await s.call("search_acts", args)).acts.map((a: { key: string }) => a.key);
    expect(await keys({ title: "codului fiscal" })).toEqual(["cod-fiscal", "norme-cod-fiscal"]);
    expect(await keys({ title: "e-factura" })).toEqual(["omf-1365-2021", "omf-1365-2021-procedura"]);
    expect(await keys({ number: "227" })).toEqual(["cod-fiscal"]);
    expect(await keys({ number: "1.212/2009" })).toEqual(["decret-1212-2009"]);
    expect(await keys({ year: 2008 })).toEqual(["oug-44-2008"]);
    expect(await keys({ type: "ordonanță de urgență" })).toEqual(["oug-44-2008"]);
    const none = await s.call("search_acts", { title: "codul rutier" });
    expect(none).toMatchObject({ ok: true, count: 0, held: ACTS.length, note: expect.stringContaining("does not hold it") });
    expect((await s.call("search_acts", {})).error).toMatchObject({ kind: "input" });
    expect((await s.call("search_acts", { number: "abc" })).error).toMatchObject({ kind: "input" });
  });

  it("answer typed structured content beside the text, with checked_at and the authentic text, for every reader", async () => {
    const s = await connected();
    for (const [name, args] of [
      ["act_outline", { act: "cod-fiscal" }],
      ["act_outline", { act: "cod-fiscal", as_of: "2026-10-20" }],
      ["read_articles", { act: "Legea 227/2015", articles: "1-3" }],
      ["read_points", { act: "norme-cod-fiscal", division: "Titlul II", points: "13" }],
      ["read_annex", { act: "norme-cod-fiscal", annex: "1" }],
      ["search_in_act", { act: "cod-fiscal", query: "principiile fiscalitatii" }],
      ["export_act", { act: "109879" }],
    ] as const) {
      const result = await s.raw(name, args);
      const answer = JSON.parse(result.content[0].text);
      expect(result.isError, `${name} ${result.content[0].text.slice(0, 300)}`).toBeUndefined();
      expect(result.structuredContent, name).toEqual(answer);
      expect(answer, name).toMatchObject({ checked_at: CHECKED, authentic_text: expect.stringContaining("Monitorul Oficial"), url: expect.stringContaining("https://legislatie.just.ro/Public/DetaliiDocument/") });
      expect(answer.fetched_at, name).toBeUndefined();
    }
  });

  it("leave checked_at out, and say so, when the comparison was not recorded", async () => {
    const s = await connected(heldWorld(rowsOf(ACTS.map((act) => ({ ...act, checkedAt: null })))));
    for (const answer of [await s.call("read_articles", { act: "cod-fiscal", articles: "2" }), await s.call("health")]) {
      expect(answer.checked_at).toBeUndefined();
      expect(answer.note).toContain("not recorded");
    }
  });

  it("refuse an act that is not held, with what is held and where to read it", async () => {
    const s = await connected();
    const { error } = await s.call("read_articles", { act: "https://legislatie.just.ro/Public/DetaliiDocument/999", articles: "1" });
    expect(error).toMatchObject({ kind: "not_found", message: expect.stringMatching(/a copy of 6 acts.*codes.*DetaliiDocument\/999/), remedy: expect.stringContaining("codes") });
  });
});

describe("the hosted tool surface", () => {
  it("lists the tools, arguments and descriptions of its own snapshot, by the names of the live server, every one classified read", async () => {
    const s = await connected();
    const { tools } = await s.client.listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("./tools.worker.snapshot.json");
    expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(POLICY).sort());
    expect(tools.some((tool) => "fresh" in (tool.inputSchema.properties ?? {}))).toBe(false);
    const world = heldWorld();
    expect(() => checkPolicy("legislatie", (server) => registerHeld(server, world.copy, world.documents), POLICY)).not.toThrow();
  });

  it("gives a client instructions of the length a directory takes", () => {
    expect(HELD_INSTRUCTIONS.length).toBeGreaterThanOrEqual(250);
    expect(HELD_INSTRUCTIONS.length).toBeLessThanOrEqual(800);
  });
});

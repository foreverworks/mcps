/**
 * The server as a client sees it, through the kit's guard, over a fake portal
 * and fake documents. The pure domain modules another slice writes are stood
 * in for (test/fakeDomain.ts); delete the `vi.mock` lines to run the same
 * tests against the real ones. No network.
 */
import { checkPolicy, connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";
import { describe, expect, it, vi } from "vitest";

import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { fakeDeps, fakeDocuments, fakePortal } from "./fixtures.js";

vi.mock("../src/domain/acts.js", async () => await import("./fakeDomain.js"));
vi.mock("../src/domain/articles.js", async () => await import("./fakeDomain.js"));
vi.mock("../src/domain/search.js", async () => await import("./fakeDomain.js"));
vi.mock("../src/domain/versions.js", async () => await import("./fakeDomain.js"));

const connected = async (portal = fakePortal()) => {
  const deps = fakeDeps(portal);
  const documents = fakeDocuments();
  const server = new McpServer({ name: "legislatie", version: "test" });
  registerAll(guard(server, { service: "legislatie", policy: POLICY, log: () => undefined }), deps, documents);
  const client = await connectInMemory(server);
  const raw = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as unknown as { content: [{ text: string }]; structuredContent?: unknown; isError?: boolean };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => JSON.parse((await raw(name, args)).content[0].text);
  return { client, call, raw, portal, documents };
};

describe("the tools", () => {
  it("answers health and the codes without reading any act", async () => {
    const s = await connected();
    expect(await s.call("health")).toMatchObject({ ok: true, search_service: "answering", codes: 2 });
    expect((await s.call("codes")).codes.map((c: { key: string }) => c.key)).toEqual(["cod-fiscal", "cod-civil"]);
    expect(s.documents.reads).toEqual([]);
  });

  it("searches acts, and reads an act's outline, articles and text hits", async () => {
    const s = await connected();
    expect(await s.call("search_acts", { title: "cod fiscal", type: "lege" })).toMatchObject({ count: 1, acts: [{ doc_id: 100 }] });
    expect(await s.call("act_outline", { act: "cod-fiscal" })).toMatchObject({ doc_id: 100, article_count: 8, versions_total: 3 });
    expect(await s.call("read_articles", { act: "cod-fiscal", articles: "2" })).toMatchObject({ articles: [{ number: "2", text: "Cota este de 10%." }] });
    expect(await s.call("read_articles", { act: "cod-fiscal", articles: "2", as_of: "2024-07-01", notes: false })).toMatchObject({ doc_id: 102, articles: [{ text: "Cota este de 16%." }] });
    expect(await s.call("search_in_act", { act: "cod-fiscal", query: "termenul" })).toMatchObject({ count: 1, hits: [{ number: "3" }] });
  });

  it("answers typed structured content beside the text, the same JSON, for every tool", async () => {
    const s = await connected();
    for (const [name, args] of [
      ["health", {}],
      ["codes", {}],
      ["search_acts", { year: 2099 }],
      ["act_outline", { act: "cod-fiscal" }],
      ["act_outline", { act: "cod-fiscal", as_of: "2024-07-01" }],
      ["read_articles", { act: "cod-fiscal", articles: "1-3", neighbours: true }],
      ["read_articles", { act: "cod-fiscal", articles: "2, 99", notes: false }],
      ["search_in_act", { act: "200", query: "cod" }],
    ] as const) {
      const result = await s.raw(name, args);
      expect(result.isError, name).toBeUndefined();
      expect(result.structuredContent, name).toEqual(JSON.parse(result.content[0].text));
    }
  });

  it("says in every answer about an act which form it is and that only Monitorul Oficial is authentic", async () => {
    const s = await connected();
    for (const answer of [await s.call("act_outline", { act: "cod-fiscal" }), await s.call("read_articles", { act: "200", articles: "1" }), await s.call("search_in_act", { act: "cod-fiscal", query: "cod" })]) {
      expect(answer).toMatchObject({ form: expect.stringMatching(/^(consolidated|basic)$/), fetched_at: "2026-12-11T09:30:00.000Z", url: expect.stringContaining("https://legislatie.just.ro/Public/DetaliiDocument/") });
      expect(answer.authentic_text).toContain("Monitorul Oficial");
    }
  });
});

describe("failures", () => {
  it("answers an error with its kind, message and remedy, and isError", async () => {
    const s = await connected();
    const early = await s.raw("act_outline", { act: "cod-fiscal", as_of: "2000-01-01" });
    expect(early.isError).toBe(true);
    expect(early.structuredContent).toBeUndefined();
    expect(JSON.parse(early.content[0].text).error).toMatchObject({ kind: "not_found", message: expect.stringContaining("2023-01-01"), remedy: expect.any(String) });
    expect((await s.call("read_articles", { act: "cod-fiscal", articles: "x" })).error).toMatchObject({ kind: "input" });
    expect((await s.call("search_acts", {})).error).toMatchObject({ kind: "input" });
    expect((await s.call("act_outline", { act: "999" })).error).toMatchObject({ kind: "not_found" });
  });

  it("tells the host that cannot reach the portal what to do", async () => {
    const portal = fakePortal();
    portal.failPing({ kind: "api", status: 0, message: "no connection" });
    const s = await connected(portal);
    const answer = await s.call("health");
    expect(answer.error).toMatchObject({ kind: "api", remedy: expect.stringContaining("refuses some networks") });
  });

  it("refuses arguments of the wrong shape before any use case runs", async () => {
    const s = await connected();
    for (const [name, args] of [
      ["act_outline", { act: "cod-fiscal", as_of: "yesterday" }],
      ["act_outline", { act: "" }],
      ["read_articles", { act: "cod-fiscal" }],
      ["search_in_act", { act: "cod-fiscal", query: "x", limit: 26 }],
      ["search_acts", { year: 1500 }],
      ["search_acts", { title: "x", page: -1 }],
    ] as const) {
      expect((await s.raw(name, args)).isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(s.documents.reads).toEqual([]);
  });
});

describe("the tool surface", () => {
  it("lists the same tools, arguments and descriptions as the snapshot, every one classified read", async () => {
    const s = await connected();
    const { tools } = await s.client.listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("./tools.snapshot.json");
    expect(() => checkPolicy("legislatie", (server) => registerAll(server, fakeDeps(), fakeDocuments()), POLICY)).not.toThrow();
    expect(Object.values(POLICY).every((p) => p.access === "read")).toBe(true);
  });
});

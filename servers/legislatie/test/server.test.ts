/**
 * The server as a client sees it, through the kit's guard, over the real
 * domain, parser and document cache. Only the network is replaced: the portal
 * port serves the captured pages and search answers in test/fixtures
 * (test/portalFake.ts). No network.
 */
import { checkPolicy, connectInMemory, guard, McpServer } from "@foreverworks/mcp-kit";
import { describe, expect, it } from "vitest";

import { makeDocuments } from "../src/app/documents.js";
import { CODES } from "../src/domain/acts.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { DECREE, depsOf, FETCHED, fakePortal, FISCAL } from "./portalFake.js";
import { articleOf, parsedFixture } from "./support.js";

const fiscal = parsedFixture("cod-fiscal-315385", FISCAL);

const connected = async (portal = fakePortal()) => {
  const deps = depsOf(portal);
  const documents = makeDocuments(deps);
  const server = new McpServer({ name: "legislatie", version: "test" });
  registerAll(guard(server, { service: "legislatie", policy: POLICY, log: () => undefined }), deps, documents);
  const client = await connectInMemory(server);
  const raw = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as unknown as { content: [{ text: string }]; structuredContent?: unknown; isError?: boolean };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => JSON.parse((await raw(name, args)).content[0].text);
  return { client, call, raw, portal };
};

describe("the tools", () => {
  it("answers health and the codes without reading any act", async () => {
    const s = await connected();
    expect(await s.call("health")).toMatchObject({ ok: true, search_service: "answering", codes: CODES.length });
    expect((await s.call("codes")).codes.map((c: { key: string }) => c.key)).toEqual(CODES.map((c) => c.key));
    expect(s.portal.fetched).toEqual([]);
  });

  it("searches acts, and reads an act's outline, articles and text hits", async () => {
    const s = await connected();
    expect(await s.call("search_acts", { number: "227", type: "lege" })).toMatchObject({ count: 2, acts: [{ doc_id: 171280 }, { doc_id: 176192 }] });
    expect(await s.call("act_outline", { act: "cod-fiscal" })).toMatchObject({ doc_id: FISCAL, article_count: 9, versions_total: 93 });
    expect(await s.call("read_articles", { act: "cod-fiscal", articles: "2" })).toMatchObject({ articles: [{ number: "2", text: articleOf(fiscal, "2").text }] });
    const earlier = await s.call("read_articles", { act: "cod-fiscal", articles: "2", as_of: "2026-10-20", notes: false });
    expect(earlier).toMatchObject({ doc_id: 314311, articles: [{ number: "2" }] });
    expect(earlier.articles[0].notes).toBeUndefined();
    expect(await s.call("search_in_act", { act: "cod-fiscal", query: "principiile fiscalitatii" })).toMatchObject({ hits: [{ number: "3" }] });
  });

  it("answers typed structured content beside the text, the same JSON, for every tool", async () => {
    const s = await connected();
    for (const [name, args] of [
      ["health", {}],
      ["codes", {}],
      ["search_acts", { year: 2015 }],
      ["act_outline", { act: "cod-fiscal" }],
      ["act_outline", { act: "cod-fiscal", as_of: "2026-10-20" }],
      ["read_articles", { act: "cod-fiscal", articles: "1-3", neighbours: true }],
      ["read_articles", { act: "cod-fiscal", articles: "2, 99", notes: false }],
      ["search_in_act", { act: "130143", query: "izvoarele dreptului civil" }],
    ] as const) {
      const result = await s.raw(name, args);
      expect(result.isError, name).toBeUndefined();
      expect(result.structuredContent, name).toEqual(JSON.parse(result.content[0].text));
    }
  });

  it("says in every answer about an act which form it is and that only Monitorul Oficial is authentic", async () => {
    const s = await connected();
    for (const answer of [await s.call("act_outline", { act: "cod-fiscal" }), await s.call("read_articles", { act: String(DECREE), articles: "UNIC" }), await s.call("search_in_act", { act: "cod-fiscal", query: "impozite" })]) {
      expect(answer).toMatchObject({ form: expect.stringMatching(/^(consolidated|basic)$/), fetched_at: new Date(FETCHED).toISOString(), url: expect.stringContaining("https://legislatie.just.ro/Public/DetaliiDocument/") });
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
    expect(JSON.parse(early.content[0].text).error).toMatchObject({ kind: "not_found", message: expect.stringContaining("2016-01-01"), remedy: expect.any(String) });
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
    expect(s.portal.fetched).toEqual([]);
  });
});

describe("the tool surface", () => {
  it("lists the same tools, arguments and descriptions as the snapshot, every one classified read", async () => {
    const s = await connected();
    const { tools } = await s.client.listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("./tools.snapshot.json");
    expect(() => checkPolicy("legislatie", (server) => registerAll(server, depsOf(), makeDocuments(depsOf())), POLICY)).not.toThrow();
    expect(Object.values(POLICY).every((p) => p.access === "read")).toBe(true);
  });
});

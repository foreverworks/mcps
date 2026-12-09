import { describe, expect, it, vi } from "vitest";

import { makeConfiguredModel } from "../src/app/configured.js";
import type { EmbeddingModel, ModelInfo } from "../src/app/ports.js";
import { asAppError, fail } from "../src/domain/errors.js";

const setup = (served: ModelInfo = { model: "example/embed", revision: "one" }, dimension = 2) => {
  const state = { served, down: false };
  const info = vi.fn(async () => (state.down ? fail({ kind: "model", endpoint: "embed", message: "no answer" }) : state.served));
  const embed = vi.fn(async (texts: readonly string[]) => texts.map(() => Array.from({ length: dimension }, () => 1)));
  const model: EmbeddingModel = { name: "example", embedder: { info, embed }, queryPrompt: "query", remote: {} };
  let time = 0;
  const configured = makeConfiguredModel({ model, identity: "example/embed@one", dimension: 2, now: () => time });
  return { state, info, embed, configured, advance: () => { time += 3_600_001; } };
};

const failureOf = async (run: Promise<unknown>) => run.then(() => undefined, asAppError);

describe("a model with a configured identity and dimension", () => {
  it("describes itself without asking its endpoint, and keeps what the model had", async () => {
    const s = setup();
    s.state.down = true;
    expect(await s.configured.embedder.info()).toEqual({ model: "example/embed@one", dimension: 2 });
    expect(s.configured.name).toBe("example");
    expect(s.configured.queryPrompt).toBe("query");
    expect(s.info).not.toHaveBeenCalled();
    expect(await failureOf(s.configured.localInfo?.() ?? Promise.resolve())).toMatchObject({ kind: "model" });
  });

  it("checks the endpoint when it embeds, passes the options on, and trusts the answer for an hour", async () => {
    const s = setup();
    await s.configured.embedder.embed(["a"], { prompt: "query" });
    await s.configured.embedder.embed(["b"]);
    expect(s.info).toHaveBeenCalledTimes(1);
    expect(s.embed.mock.calls).toEqual([[["a"], { prompt: "query" }], [["b"], undefined]]);
    s.advance();
    await s.configured.embedder.embed(["c"]);
    expect(s.info).toHaveBeenCalledTimes(2);
  });

  it("refuses an endpoint that serves another model, and asks again on the next use", async () => {
    const s = setup({ model: "example/embed", revision: "two" });
    expect(await failureOf(s.configured.embedder.embed(["a"]))).toMatchObject({ kind: "mismatch" });
    expect(s.embed).not.toHaveBeenCalled();
    s.state.served = { model: "example/embed", revision: "one" };
    expect(await s.configured.embedder.embed(["a"])).toHaveLength(1);
  });

  it("refuses vectors of another length than the configured dimension", async () => {
    const s = setup({ model: "example/embed", revision: "one" }, 3);
    const failure = await failureOf(s.configured.embedder.embed(["a"]));
    expect(failure).toMatchObject({ kind: "mismatch" });
    expect(failure?.message).toContain("RAG_EMBED_DIMENSION");
  });

  it("lets an endpoint that is down fail as the endpoint, so a caller can tell it from a mismatch", async () => {
    const s = setup();
    s.state.down = true;
    expect(await failureOf(s.configured.embedder.embed(["a"]))).toMatchObject({ kind: "model" });
  });
});

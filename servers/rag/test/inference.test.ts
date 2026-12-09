import { describe, expect, it, vi } from "vitest";

import { makeQueryInference } from "../src/app/inference.js";
import type { EmbeddingModel, InferenceTrace, RemoteEmbedder, Reranker } from "../src/app/ports.js";
import { asAppError, fail } from "../src/domain/errors.js";
import { NO_USAGE, PROBE_TEXTS } from "../src/domain/provider.js";

const setup = () => {
  const local = vi.fn(async (texts: readonly string[]) => texts.map(() => [1, 0]));
  const model: EmbeddingModel = { name: "example", embedder: { info: async () => ({ model: "example/embed", revision: "one" }), embed: local }, remote: {} };
  const embed = vi.fn(async (texts: readonly string[]) => texts.map(() => [1, 0]));
  const remote: RemoteEmbedder = { provider: "cloudflare", model: "@cf/example/embed", batch: 32, missing: async () => [], embed: async (texts) => ({ vectors: await embed(texts), usage: NO_USAGE }) };
  const localRank = vi.fn(async (_query: string, texts: readonly string[]) => texts.map((_, index) => ({ index, score: 1 / (index + 1) })));
  const reranker: Reranker = { info: async () => ({ model: "example/rerank" }), rerank: localRank };
  const rank = vi.fn(async (_query: string, texts: readonly string[]) => ({ scores: texts.map((_, index) => ({ index, score: 0.9 })), usage: NO_USAGE }));
  const traces: InferenceTrace[] = [];
  let time = 0;
  const inference = makeQueryInference({ provider: "cloudflare", remote: () => remote, remoteReranker: { model: "@cf/example/rerank", rerank: rank }, localReranker: reranker, batch: 2, timeoutMs: 2000, now: () => time, observe: (t) => traces.push(t) });
  return { inference, model, remote, local, embed, localRank, rank, traces, advance: () => { time += 3_600_001; } };
};

describe("query inference", () => {
  it("probes equivalence once, uses remote for both stages, and refreshes a successful probe", async () => {
    const s = setup();
    const result = await s.inference.embed(s.model, ["question"], 2);
    expect(result.trace.provider).toBe("cloudflare");
    expect(s.embed.mock.calls.map(([texts]) => texts)).toEqual([PROBE_TEXTS, ["question"]]);
    const localCalls = s.local.mock.calls.length;
    await s.inference.embed(s.model, ["another"], 2);
    expect(s.local).toHaveBeenCalledTimes(localCalls);
    expect((await s.inference.rerank("question", ["one", "two", "three"])).trace.provider).toBe("cloudflare");
    expect(s.localRank).not.toHaveBeenCalled();
    s.advance();
    await s.inference.embed(s.model, ["question"], 2);
    expect(s.embed.mock.calls.filter(([texts]) => texts === PROBE_TEXTS)).toHaveLength(2);
  });

  it.each(["quota", "rate_limited", "unreachable", "auth", "rejected"] as const)("falls back after %s, redacts the failure, and retries remote on the next call", async (reason) => {
    const s = setup();
    await s.inference.embed(s.model, ["warm"], 2);
    s.embed.mockRejectedValueOnce({});
    // Tagged provider failures, including an error that echoes private input.
    s.rank.mockImplementationOnce(async () => fail({ kind: "provider", provider: "cloudflare", reason, status: 429, message: "private question secret-token" }));
    const result = await s.inference.rerank("private question", ["one", "two", "three"]);
    expect(result.trace).toMatchObject({ provider: "local", fallback: { reason: reason === "rejected" ? "invalid_response" : reason, status: 429 } });
    expect(JSON.stringify(s.traces)).not.toMatch(/private question|secret-token/);
    expect((await s.inference.rerank("question", ["one", "two"])).trace.provider).toBe("cloudflare");
    expect((await s.inference.embed(s.model, ["question"], 2)).trace.provider).toBe("local");
    expect((await s.inference.embed(s.model, ["question"], 2)).trace.provider).toBe("cloudflare");
  });

  it("rejects incompatible probes and invalid query vectors, without caching a failure", async () => {
    const s = setup();
    s.embed.mockResolvedValueOnce(PROBE_TEXTS.map(() => [0, 1]));
    expect((await s.inference.embed(s.model, ["q"], 2)).trace.fallback?.reason).toBe("incompatible_vectors");
    expect((await s.inference.embed(s.model, ["q"], 2)).trace.provider).toBe("cloudflare");
    for (const vector of [[1], [0, 0], [NaN, 1], [Infinity, 1]]) {
      s.embed.mockResolvedValueOnce([vector]);
      expect((await s.inference.embed(s.model, ["q"], 2)).trace.fallback?.reason).toBe("invalid_response");
    }
  });

  /** The same model with its identity and dimension configured, as RAG_EMBED_IDENTITY and RAG_EMBED_DIMENSION make it. */
  const configuredOf = (model: EmbeddingModel): EmbeddingModel => ({ ...model, localInfo: async () => ({ model: "example/embed", revision: "one" }) });
  const unreachable = () => fail({ kind: "model", endpoint: "embed", unreachable: true, message: "no answer" });

  it("uses the remote answer for a configured model when its local endpoint cannot be reached, spends nothing on a probe, and probes on a later question", async () => {
    const s = setup();
    const model = configuredOf(s.model);
    s.local.mockImplementation(async () => unreachable());
    const first = await s.inference.embed(model, ["question"], 2);
    expect(first.trace).toMatchObject({ provider: "cloudflare", model: "@cf/example/embed" });
    expect(first.trace.fallback).toBeUndefined();
    expect(s.embed.mock.calls.map(([texts]) => texts)).toEqual([["question"]]);
    expect((s.inference.status() as unknown as { probes: unknown[] }).probes).toEqual([]);
    await s.inference.embed(model, ["again"], 2);
    expect(s.local).toHaveBeenCalledTimes(2);
    // The endpoint is back: the next question is probed once, then trusted.
    s.local.mockImplementation(async (texts: readonly string[]) => texts.map(() => [1, 0]));
    await s.inference.embed(model, ["third"], 2);
    expect(s.embed.mock.calls.map(([texts]) => texts)).toEqual([["question"], ["again"], PROBE_TEXTS, ["third"]]);
    expect((s.inference.status() as unknown as { probes: unknown[] }).probes).toHaveLength(1);
  });

  it("uses the remote answer for a configured model whose local endpoint serves another model", async () => {
    const s = setup();
    s.local.mockImplementation(async () => fail({ kind: "mismatch", message: "serves another model" }));
    const out = await s.inference.embed(configuredOf(s.model), ["question"], 2);
    expect(out.trace).toMatchObject({ provider: "cloudflare" });
    expect(out.trace.fallback).toBeUndefined();
    expect(s.embed.mock.calls.map(([texts]) => texts)).toEqual([["question"]]);
  });

  it("does not take a local endpoint that answers with an error for one that is down", async () => {
    const s = setup();
    s.local.mockImplementationOnce(async () => fail({ kind: "model", endpoint: "embed", status: 503, message: "answered 503" }));
    const out = await s.inference.embed(configuredOf(s.model), ["question"], 2);
    expect(out.trace).toMatchObject({ provider: "local", fallback: { reason: "unreachable", status: 503 } });
  });

  it("does not skip the probe for a model whose identity is asked of its endpoint: every failure of the endpoint is the failure", async () => {
    const s = setup();
    s.local.mockImplementation(async () => unreachable());
    expect(await s.inference.embed(s.model, ["question"], 2).then(() => undefined, asAppError)).toMatchObject({ kind: "model", unreachable: true });
    expect(s.embed).not.toHaveBeenCalled();
    s.local.mockImplementation(async (texts: readonly string[]) => texts.map(() => [1, 0]));
    s.local.mockImplementationOnce(async () => fail({ kind: "mismatch", message: "serves another model" }));
    expect((await s.inference.embed(s.model, ["question"], 2)).trace).toMatchObject({ provider: "local", fallback: { reason: "incompatible_vectors" } });
  });

  it("gives the local endpoint a deadline, so one that never answers does not hold a search", async () => {
    const s = setup();
    const hanging: EmbeddingModel = {
      ...configuredOf(s.model),
      embedder: {
        info: async () => ({ model: "example/embed", revision: "one" }),
        // Answers nothing until the caller gives up, as a request cancelled by its signal does.
        embed: (_texts, options) => new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject({ kind: "model", endpoint: "embed", unreachable: true, message: "aborted" }), { once: true })),
      },
    };
    const inference = makeQueryInference({ provider: "cloudflare", remote: () => s.remote, remoteReranker: { model: "@cf/example/rerank", rerank: s.rank }, localReranker: undefined, batch: 2, timeoutMs: 20 });
    const out = await inference.embed(hanging, ["question"], 2);
    expect(out.trace).toMatchObject({ provider: "cloudflare" });
    expect(out.trace.fallback).toBeUndefined();
  });

  it("falls back to the local endpoint when Workers AI fails, and only then embeds a question there", async () => {
    const s = setup();
    await s.inference.embed(s.model, ["warm"], 2);
    const questions = () => s.local.mock.calls.filter(([texts]) => texts.includes("question"));
    expect((await s.inference.embed(s.model, ["question"], 2)).trace.provider).toBe("cloudflare");
    expect(questions()).toHaveLength(0);
    s.embed.mockRejectedValueOnce({});
    expect((await s.inference.embed(s.model, ["question"], 2)).trace).toMatchObject({ provider: "local", fallback: { reason: "unreachable" } });
    expect(questions()).toHaveLength(1);
  });

  it("redoes the whole rerank locally if a later remote batch fails", async () => {
    const s = setup();
    s.rank.mockImplementationOnce(async () => ({ scores: [{ index: 1, score: 0.2 }, { index: 0, score: 0.1 }], usage: NO_USAGE }));
    s.rank.mockImplementationOnce(async () => { throw new Error("TimeoutError"); });
    const out = await s.inference.rerank("q", ["one", "two", "three"]);
    expect(out.trace).toMatchObject({ provider: "local", fallback: { reason: "timeout" } });
    expect(s.localRank.mock.calls.map(([, texts]) => texts)).toEqual([["one", "two"], ["three"]]);
    expect(out.scores.map((s) => s.score)).toEqual([1, 1, 0.5]);
  });

  it("reprobes after a local revision changes and declines unmapped query prompts", async () => {
    const s = setup();
    await s.inference.embed(s.model, ["q"], 2);
    const changed = { ...s.model, embedder: { ...s.model.embedder, info: async () => ({ model: "example/embed", revision: "two" }) } };
    await s.inference.embed(changed, ["q"], 2);
    expect(s.embed.mock.calls.filter(([texts]) => texts === PROBE_TEXTS)).toHaveLength(2);
    expect((await s.inference.embed({ ...s.model, queryPrompt: "query" }, ["q"], 2)).trace.fallback?.reason).toBe("incompatible_vectors");
  });
});

/**
 * The remote extractor against a real sidecar server on an ephemeral port, with a fake extractor behind it:
 * what crosses the wire, what is refused, and what a dead sidecar says.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { extractorFrom } from "../src/composition.js";
import type { Extracted, Extractor } from "../src/app/ports.js";
import { asAppError, fail } from "../src/domain/errors.js";
import type { Kind } from "../src/domain/kinds.js";
import { makeRemoteExtractor } from "../src/infra/extractRemote.js";
import { makeExtractServer } from "../src/infra/extractServer.js";

const TOKEN = "t0ken-of-the-test";
const MAX = 1024;

type Seen = { readonly name: string; readonly bytes: string; readonly kind: unknown; readonly language: string; readonly ocr: boolean };
const seen: Seen[] = [];

const extracted: Extracted = {
  sections: [
    { location: "page 1", text: "The lamp is lit at dusk." },
    { location: "page 2", text: "Ștefan citește cărți." },
  ],
  pages: 2,
  ocrPages: 1,
  warnings: ["page 2 was read by OCR"],
  complete: false,
};

const fake: Extractor = {
  extract: async (file, options) => {
    seen.push({ name: file.name, bytes: file.bytes.toString("utf8"), kind: file.kind, language: options.language, ocr: options.ocr });
    if (file.name === "broken.pdf") return fail({ kind: "extract", tool: "ocrmypdf", message: "ocrmypdf failed on this file" });
    if (file.name === "crash.pdf") throw new Error("something unexpected");
    return extracted;
  },
  tools: async () => ({ pdftotext: "pdftotext version 24.08.0", pandoc: "pandoc 3.1" }),
};

let server: Server;
let url: string;
let dir: string;
let tokenFile: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rag-extract-test-"));
  tokenFile = join(dir, "token");
  await writeFile(tokenFile, `${TOKEN}\n`);
  server = makeExtractServer({ extractor: fake, token: TOKEN, maxBytes: MAX });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

const remote = (over: { url?: string; tokenFile?: string | undefined; timeoutMs?: number } = {}) =>
  makeRemoteExtractor({ url: over.url ?? url, tokenFile: "tokenFile" in over ? over.tokenFile : tokenFile, timeoutMs: over.timeoutMs ?? 10_000 });

const file = (name: string, text: string, kind: Kind = { kind: "text" }) => ({ name, bytes: Buffer.from(text), kind });

const failure = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (thrown) {
    return asAppError(thrown);
  }
  return undefined;
};

describe("remote extractor", () => {
  it("round-trips the bytes, the name, the kind and the options, and the whole Extracted", async () => {
    const out = await remote().extract(file("ärende 1.docx", "bytes of the file", { kind: "pandoc", from: "docx" }), { language: "ron", ocr: true });
    expect(out).toEqual(extracted);
    expect(out.complete).toBe(false);
    expect(seen.at(-1)).toEqual({ name: "ärende 1.docx", bytes: "bytes of the file", kind: { kind: "pandoc", from: "docx" }, language: "ron", ocr: true });
    await remote().extract(file("a.txt", "x"), { language: "eng", ocr: false });
    expect(seen.at(-1)?.ocr).toBe(false);
  });

  it("keeps a failure of the parsers as the failure the server would have had in process", async () => {
    const error = await failure(() => remote().extract(file("broken.pdf", "x"), { language: "eng", ocr: true }));
    expect(error).toEqual({ kind: "extract", tool: "ocrmypdf", message: "ocrmypdf failed on this file" });
    const unexpected = await failure(() => remote().extract(file("crash.pdf", "x"), { language: "eng", ocr: true }));
    expect(unexpected?.kind).toBe("extract");
    expect(unexpected?.message).toContain("something unexpected");
  });

  it("lists the sidecar's tools", async () => {
    expect(await remote().tools()).toEqual({ pdftotext: "pdftotext version 24.08.0", pandoc: "pandoc 3.1" });
  });

  it("refuses a wrong token, naming the setting, and serves nothing", async () => {
    const wrong = join(dir, "wrong");
    await writeFile(wrong, "not-the-token");
    const before = seen.length;
    const error = await failure(() => remote({ tokenFile: wrong }).extract(file("a.txt", "x"), { language: "eng", ocr: false }));
    expect(error).toMatchObject({ kind: "config", variable: "RAG_EXTRACT_TOKEN_FILE" });
    expect(seen.length).toBe(before);
    expect(await remote({ tokenFile: wrong }).tools()).toEqual({ extractor: expect.stringContaining("missing") });
    // And with no Authorization header at all.
    expect((await fetch(`${url}/tools`)).status).toBe(401);
    expect((await fetch(`${url}/tools`, { headers: { authorization: "Bearer " } })).status).toBe(401);
  });

  it("answers /healthz without a token and nothing else without one", async () => {
    expect(await (await fetch(`${url}/healthz`)).text()).toBe("ok");
    expect((await fetch(`${url}/extract`, { method: "POST", body: "x" })).status).toBe(401);
    expect((await fetch(`${url}/nothing`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
  });

  it("refuses a body over the limit, declared or streamed", async () => {
    const before = seen.length;
    const error = await failure(() => remote().extract(file("big.txt", "x".repeat(MAX + 1)), { language: "eng", ocr: false }));
    expect(error).toMatchObject({ kind: "input" });
    expect(error?.message).toContain("RAG_MAX_FILE_BYTES");
    // No Content-Length: a chunked body is counted as it arrives.
    const chunked = await fetch(`${url}/extract`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "x-rag-name": "c.txt", "x-rag-kind": '{"kind":"text"}', "x-rag-language": "eng", "x-rag-ocr": "false" },
      body: new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array(MAX)); c.enqueue(new Uint8Array(MAX)); c.close(); } }),
      duplex: "half",
    }).catch(() => undefined);
    if (chunked !== undefined) expect(chunked.status).toBe(413);
    expect(seen.length).toBe(before);
    // Exactly the limit is accepted.
    await expect(remote().extract(file("ok.txt", "x".repeat(MAX)), { language: "eng", ocr: false })).resolves.toEqual(extracted);
  });

  it("refuses a request that lacks what the extractor needs", async () => {
    const response = await fetch(`${url}/extract`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "x" });
    expect(response.status).toBe(400);
  });

  it("names RAG_EXTRACT_URL when the sidecar is down", async () => {
    const closed = makeExtractServer({ extractor: fake, token: TOKEN, maxBytes: MAX });
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const dead = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const error = await failure(() => remote({ url: dead }).extract(file("a.txt", "x"), { language: "eng", ocr: false }));
    expect(error).toMatchObject({ kind: "extract", tool: "RAG_EXTRACT_URL" });
    expect(error?.message).toContain(dead);
    // health lists it as a missing extractor instead of failing.
    const tools = await remote({ url: dead }).tools();
    expect(tools["extractor"]).toMatch(/^missing .*RAG_EXTRACT_URL/u);
  });

  it("gives up after the deadline, naming RAG_EXTRACT_URL", async () => {
    const slow = makeExtractServer({ extractor: { ...fake, extract: () => new Promise(() => undefined) }, token: TOKEN, maxBytes: MAX });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    const slowUrl = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    try {
      const error = await failure(() => remote({ url: slowUrl, timeoutMs: 150 }).extract(file("a.txt", "x"), { language: "eng", ocr: false }));
      expect(error).toMatchObject({ kind: "extract", tool: "RAG_EXTRACT_URL" });
    } finally {
      slow.closeAllConnections();
      await new Promise<void>((resolve) => slow.close(() => resolve()));
    }
  });

  it("says which setting is missing when the token file is unset or unreadable", async () => {
    expect(await failure(() => remote({ tokenFile: undefined }).extract(file("a.txt", "x"), { language: "eng", ocr: false }))).toMatchObject({ kind: "config", variable: "RAG_EXTRACT_TOKEN_FILE" });
    expect(await failure(() => remote({ tokenFile: join(dir, "absent") }).extract(file("a.txt", "x"), { language: "eng", ocr: false }))).toMatchObject({ kind: "config", variable: "RAG_EXTRACT_TOKEN_FILE" });
  });
});

describe("extractorFrom", () => {
  it("runs the parsers in process when RAG_EXTRACT_URL is unset, and the sidecar when it is set", async () => {
    const local = extractorFrom({});
    const out = await local.extract(file("a.md", "# Title\n\nBody."), { language: "eng", ocr: false });
    expect(out.sections.length).toBeGreaterThan(0);
    expect(seen.some((s) => s.name === "a.md")).toBe(false);
    const viaSidecar = extractorFrom({ RAG_EXTRACT_URL: url, RAG_EXTRACT_TOKEN_FILE: tokenFile });
    expect(await viaSidecar.extract(file("a.md", "# Title"), { language: "eng", ocr: false })).toEqual(extracted);
    expect(seen.at(-1)?.name).toBe("a.md");
  });

  it("stops at start on a URL it cannot use or that egress does not allow", () => {
    expect(() => extractorFrom({ RAG_EXTRACT_URL: "not a url" })).toThrow();
    expect(() => extractorFrom({ RAG_EXTRACT_URL: url, MCP_EGRESS_ALLOW: "other.example.com" })).toThrow();
    expect(() => extractorFrom({ RAG_EXTRACT_URL: url, RAG_EXTRACT_TOKEN_FILE: tokenFile, MCP_EGRESS_ALLOW: "127.0.0.1" })).not.toThrow();
  });
});

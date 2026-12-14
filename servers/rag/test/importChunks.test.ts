import { describe, expect, it } from "vitest";

import { documentSha256, MAX_IMPORT_DOCUMENTS, parseImport } from "../src/domain/importChunks.js";
import { URL_KIND } from "../src/domain/sources/url.js";

const bytes = (lines: readonly string[]): Buffer => Buffer.from(lines.join("\n"), "utf8");
const one = (ref: string): string => JSON.stringify({ ref, chunks: [{ location: "", body: "text", embedding: [1] }] });

describe("parseImport", () => {
  it("reads both encodings of a vector, the same way", () => {
    const vector = Buffer.from(Float32Array.from([0.6, 0.8]).buffer).toString("base64");
    const parsed = parseImport(bytes([JSON.stringify({ ref: "url:https://example.org/a", chunks: [{ location: "L", body: "b", vector }, { location: "L", body: "c", embedding: [0.6, 0.8] }] })]), 2, URL_KIND);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [first, second] = parsed.documents[0]?.chunks ?? [];
    expect(Array.from(first?.vector ?? [])).toEqual(Array.from(second?.vector ?? []));
    expect(first?.vector[1]).toBeCloseTo(0.8, 6);
  });

  it("accepts a norm within the range and refuses one outside it", () => {
    const at = (x: number) => parseImport(bytes([JSON.stringify({ ref: "url:https://example.org/a", chunks: [{ location: "", body: "b", embedding: [x] }] })]), 1, URL_KIND);
    expect([at(0.99).ok, at(1.01).ok, at(0.97).ok, at(1.03).ok]).toEqual([true, true, false, false]);
  });

  it("stops at the document that is one past the cap, naming its line", () => {
    const lines = Array.from({ length: MAX_IMPORT_DOCUMENTS + 1 }, (_, i) => one(`url:https://example.org/${i}`));
    expect(parseImport(bytes(lines), 1, URL_KIND)).toEqual({ ok: false, line: MAX_IMPORT_DOCUMENTS + 1, message: expect.stringContaining(`more than ${MAX_IMPORT_DOCUMENTS} documents`) });
    expect(parseImport(bytes(lines.slice(0, MAX_IMPORT_DOCUMENTS)), 1, URL_KIND).ok).toBe(true);
  });

  it("hashes the chunks' places and texts, not their vectors", () => {
    expect(documentSha256([{ location: "a", body: "b" }])).toBe(documentSha256([{ location: "a", body: "b" }]));
    expect(documentSha256([{ location: "a", body: "b" }])).not.toBe(documentSha256([{ location: "ab", body: "" }]));
  });
});

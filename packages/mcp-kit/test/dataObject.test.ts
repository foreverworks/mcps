import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { writeDataObject } from "../src/index.js";
import { gunzipInto, parsePointer } from "../src/worker.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "data-object-"));
  dirs.push(dir);
  return dir;
};

describe("writeDataObject", () => {
  const input = { server: "demo", format: "demo/1", ext: "csv", bytes: new TextEncoder().encode("a,b\n1,2\n".repeat(100)), source: { url: "https://example.com/data.csv", etag: "abc" }, builtAt: new Date("2026-12-01T03:00:00Z") };

  it("writes the gzip and a pointer without a key, whose hash is the stored file's", () => {
    const dir = temp();
    const written = writeDataObject({ dir: join(dir, "out"), ...input });
    expect(written.objectPath).toBe(join(dir, "out", "demo.csv.gz"));
    expect(written.pointerPath).toBe(join(dir, "out", "pointer.json"));
    const stored = readFileSync(written.objectPath);
    expect(gunzipSync(stored).equals(Buffer.from(input.bytes))).toBe(true);
    expect(written.sha256).toBe(createHash("sha256").update(stored).digest("hex"));
    expect(written.bytes).toBe(input.bytes.length);
    expect(written.storedBytes).toBe(stored.length);
    expect(JSON.parse(readFileSync(written.pointerPath, "utf8"))).toEqual({
      format: "demo/1",
      built_at: "2026-12-01T03:00:00.000Z",
      bytes: input.bytes.length,
      sha256: written.sha256,
      source: input.source,
    });
  });

  it("gives the same bytes for the same input, and a pointer the Worker accepts once the job adds the key", async () => {
    const a = writeDataObject({ dir: temp(), ...input });
    const b = writeDataObject({ dir: temp(), ...input });
    expect(a.sha256).toBe(b.sha256);
    expect(readFileSync(a.pointerPath, "utf8")).toBe(readFileSync(b.pointerPath, "utf8"));
    const pointer = parsePointer(JSON.stringify({ ...(JSON.parse(readFileSync(a.pointerPath, "utf8")) as object), key: "demo/blue.csv.gz" }));
    expect(pointer.bytes).toBe(input.bytes.length);
    const stored = readFileSync(a.objectPath);
    const out = await gunzipInto(new Response(stored).body as ReadableStream<Uint8Array>, input.bytes.length);
    expect(Buffer.from(out).equals(Buffer.from(input.bytes))).toBe(true);
  });

  it("refuses a name, a format or an extension that would not round-trip", () => {
    expect(() => writeDataObject({ dir: temp(), ...input, server: "Demo" })).toThrow(/not a server name/);
    expect(() => writeDataObject({ dir: temp(), ...input, format: "other/1" })).toThrow(/is not demo\/<n>/);
    expect(() => writeDataObject({ dir: temp(), ...input, format: "demo/x" })).toThrow(/is not demo\/<n>/);
    expect(() => writeDataObject({ dir: temp(), ...input, ext: "../x" })).toThrow(/file extension/);
  });
});

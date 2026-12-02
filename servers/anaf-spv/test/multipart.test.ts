import { describe, expect, it } from "vitest";

import { multipartBody } from "../src/infra/multipart.js";

const B = "----FormBoundaryTEST";
const text = (body: Uint8Array) => new TextDecoder().decode(body);
const parsed = (made: ReturnType<typeof multipartBody>) =>
  new Request("https://example.invalid/", { method: "POST", body: made.body, headers: { "content-type": made.contentType } }).formData();

describe("a multipart body written as a browser writes it", () => {
  it("writes an empty file input as a file part with filename=\"\", which Node's FormData leaves out", async () => {
    const made = multipartBody([{ name: "docum", file: { name: "", type: "", bytes: new Uint8Array() } }], B);
    expect(made.contentType).toBe(`multipart/form-data; boundary=${B}`);
    expect(text(made.body)).toBe(`--${B}\r\nContent-Disposition: form-data; name="docum"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--${B}--\r\n`);
    expect((await parsed(made)).get("docum")).toBeInstanceOf(File);

    // What it replaces: undici drops filename="" and the part reads as text on the other side.
    const native = new FormData();
    native.set("docum", new Blob([]), "");
    expect(typeof (await new Request("https://example.invalid/", { method: "POST", body: native }).formData()).get("docum")).toBe("string");
  });

  it("keeps text, files and their order byte for byte", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0d, 0x0a]);
    const made = multipartBody(
      [
        { name: "a", value: "Buna ziua\r\nMultumesc" },
        { name: "docum", file: { name: "cerere.pdf", type: "application/pdf", bytes } },
        { name: "submit", value: "submit" },
      ],
      B,
    );
    const form = await parsed(made);
    expect([...form.keys()]).toEqual(["a", "docum", "submit"]);
    expect(form.get("a")).toBe("Buna ziua\r\nMultumesc");
    const file = form.get("docum") as File;
    expect([file.name, file.type]).toEqual(["cerere.pdf", "application/pdf"]);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  });

  it("escapes quotes and line breaks in names as the HTML standard does", () => {
    const made = multipartBody([{ name: 'a"b\r\nc', file: { name: 'x"y.pdf', type: "application/pdf", bytes: new Uint8Array() } }], B);
    expect(text(made.body)).toContain('name="a%22b%0D%0Ac"; filename="x%22y.pdf"');
  });

  it("draws a fresh boundary when none is given", () => {
    const one = multipartBody([{ name: "a", value: "1" }]).contentType;
    expect(one).toMatch(/^multipart\/form-data; boundary=----FormBoundary[0-9a-f]{24}$/);
    expect(multipartBody([{ name: "a", value: "1" }]).contentType).not.toBe(one);
  });
});

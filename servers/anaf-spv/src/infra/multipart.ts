/**
 * A multipart/form-data body written the way a browser writes a form, byte
 * for byte where it matters to a strict server. Pure.
 *
 * Why not FormData: Node's (undici) leaves `filename` out of a file part
 * whose name is empty, so an empty file input goes out as
 * `Content-Disposition: form-data; name="docum"`, which a server reads as a
 * plain text field. A browser always writes `filename=""` for a file input
 * left empty. Java servers built on Struts 1 and commons-fileupload bind a
 * file input to a FormFile and answer 500 when a text field arrives in its
 * place, so every message sent without an attachment failed.
 */

export type Part =
  | { readonly name: string; readonly value: string }
  | { readonly name: string; readonly file: { readonly name: string; readonly type: string; readonly bytes: Uint8Array } };

/** A name or file name as the HTML standard escapes it inside a header: line breaks and quotes percent-encoded. */
const quoted = (text: string): string => text.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");

/** A boundary like a browser's: long, random, and never a line of the content in practice. */
export const randomBoundary = (): string => `----FormBoundary${[...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

/**
 * The body and its content type. A file part always carries `filename`
 * (`""` for a file input left empty) and a content type
 * (`application/octet-stream` when none is known), as a browser sends them.
 */
export const multipartBody = (parts: readonly Part[], boundary: string = randomBoundary()): { readonly body: Uint8Array; readonly contentType: string } => {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const part of parts) {
    const head =
      "file" in part
        ? `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(part.name)}"; filename="${quoted(part.file.name)}"\r\nContent-Type: ${part.file.type || "application/octet-stream"}\r\n\r\n`
        : `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(part.name)}"\r\n\r\n`;
    chunks.push(encoder.encode(head), "file" in part ? part.file.bytes : encoder.encode(part.value), encoder.encode("\r\n"));
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) {
    body.set(c, at);
    at += c.byteLength;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
};

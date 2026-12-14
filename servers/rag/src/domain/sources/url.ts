import type { SourceKind } from "./kind.js";

/** A page on the web, by its https address; its version is the sha256 of what was read. */
export const URL_KIND: SourceKind = {
  name: "url",
  reference: "url:<https URL>",
  parse: (identity) => {
    let url: URL;
    try {
      url = new URL(identity);
    } catch {
      return { ok: false, error: "the rest is an https URL" };
    }
    if (url.protocol !== "https:") return { ok: false, error: "the URL is https" };
    if (url.href !== identity) return { ok: false, error: `the URL is written as a browser normalises it: ${url.href}` };
    return { ok: true, parts: { url: identity } };
  },
  format: (parts) => `url:${parts["url"] ?? ""}`,
  versioning: "latest",
  version: "the sha256 of the page as read",
  versionType: "sha256",
  fields: {
    title: { type: "string", required: false },
    published: { type: "date", required: false },
  },
  recency: "published",
  original: (parts) => ({ url: parts["url"] ?? "" }),
  staleAfterDays: 90,
};

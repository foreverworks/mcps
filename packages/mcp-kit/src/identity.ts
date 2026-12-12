import type { Icon } from "@modelcontextprotocol/server";

/**
 * What a server says about itself at initialize, from its package.json and its
 * icon given as values: the pure half of packageIdentity.ts and
 * packageVersion.ts, which read the same two files from disk. A runtime with
 * no files to read (a Cloudflare Worker, worker.ts) imports the
 * package.json as JSON and the icon as bytes when it is bundled, and gives
 * them here, so both runtimes announce the same thing from the same checks.
 *
 * `where` names the package in an error: `beside <entry module URL>` from
 * disk, the server's name from a bundle.
 */
export type PackageIdentity = {
  readonly title: string;
  readonly websiteUrl: string;
  readonly icons: readonly Icon[];
};

/** Bytes as standard base64, the way Node's Buffer writes them, with no Buffer (a Worker has none without nodejs_compat). */
const base64Of = (bytes: Uint8Array): string => {
  // In slices, so a large file does not pass more arguments than a call takes.
  const parts: string[] = [];
  for (let at = 0; at < bytes.length; at += 0x8000) parts.push(String.fromCharCode(...bytes.subarray(at, at + 0x8000)));
  return btoa(parts.join(""));
};

/**
 * A PNG as an MCP icon, inline. A data: URI rather than a link: the server is
 * local, so a client draws it without fetching anything from anyone. PNG
 * because clients must support it (SVG is a "should"); no `sizes`, as
 * GitHub's server does, for clients written before `sizes` became a list.
 */
export const pngIconOf = (bytes: Uint8Array | ArrayBuffer): Icon => ({
  src: `data:image/png;base64,${base64Of(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))}`,
  mimeType: "image/png",
});

/** The title (package.json's `mcp.title`) and the home page (`homepage`), or why the package has none. */
export const identityFields = (pkg: unknown, where: string): Omit<PackageIdentity, "icons"> => {
  const read = pkg as { readonly homepage?: unknown; readonly mcp?: { readonly title?: unknown } } | null;
  const title = read?.mcp?.title;
  if (typeof title !== "string" || title === "") throw new Error(`no mcp.title in the package.json ${where}`);
  if (typeof read?.homepage !== "string" || read.homepage === "") throw new Error(`no homepage in the package.json ${where}`);
  return { title, websiteUrl: read.homepage };
};

/** A server's identity from its parsed package.json and the bytes of its 48-pixel icon. */
export const identityOf = (pkg: unknown, icon48: Uint8Array | ArrayBuffer, where: string): PackageIdentity => ({ ...identityFields(pkg, where), icons: [pngIconOf(icon48)] });

/** The version a server announces, from its parsed package.json. */
export const versionOf = (pkg: unknown, where: string): string => {
  const version = (pkg as { readonly version?: unknown } | null)?.version;
  if (typeof version !== "string" || version.length === 0) throw new Error(`no version in the package.json ${where}`);
  return version;
};

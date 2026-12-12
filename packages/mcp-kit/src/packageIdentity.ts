import { readFileSync } from "node:fs";

import type { Icon } from "@modelcontextprotocol/server";

import { identityFields, type PackageIdentity, pngIconOf } from "./identity.js";

/**
 * What a server says about itself at initialize beyond its name and version
 * (MCP serverInfo): a person's name for it, its home page and its icon, read
 * from its own package so a client shows what the registry and the README
 * show. The title is package.json's `mcp.title` and the page its `homepage`
 * (scripts/packaging.ts); the icon is `icons/icon-48.png` beside the package,
 * which scripts/icons.ts draws.
 *
 * `entryUrl` is the entry module's `import.meta.url`, one folder below the
 * package root from dist/ and from src/ alike (packageVersion.ts). A runtime
 * with no files gives the same two as values instead (identity.ts).
 */
export type { PackageIdentity } from "./identity.js";

const pngIcon = (url: URL): Icon => pngIconOf(readFileSync(url));

export const packageIdentity = (entryUrl: string): PackageIdentity => {
  const fields = identityFields(JSON.parse(readFileSync(new URL("../package.json", entryUrl), "utf8")) as unknown, `beside ${entryUrl}`);
  return { ...fields, icons: [pngIcon(new URL("../icons/icon-48.png", entryUrl))] };
};

/** A product's icon (`icons/<product>-32.png`), for the tools of a server that serves several (serve's `products`). */
export const productIcons = (entryUrl: string, product: string): readonly Icon[] => [pngIcon(new URL(`../icons/${product}-32.png`, entryUrl))];

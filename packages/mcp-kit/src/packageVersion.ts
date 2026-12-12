import { readFileSync } from "node:fs";

import { versionOf } from "./identity.js";

/**
 * The version a server announces at initialize, read from its own package.json,
 * so the number a client sees is the number that was released.
 *
 * `entryUrl` is the entry module's `import.meta.url`. The built `dist/index.js`
 * and the source `src/index.ts` (under `tsx`) both sit one folder below the
 * package root, so the same relative path finds it either way. A runtime with
 * no files gives the parsed package.json to `versionOf` (identity.ts).
 */
export const packageVersion = (entryUrl: string): string => versionOf(JSON.parse(readFileSync(new URL("../package.json", entryUrl), "utf8")) as unknown, `beside ${entryUrl}`);

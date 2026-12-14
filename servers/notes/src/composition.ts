import { once, requestContext } from "@foreverworks/mcp-kit";

import type { Deps } from "./app/ports.js";
import { makeCatchUp } from "./app/usecases/indexes.js";
import { makeListener, makePool } from "./infra/database.js";
import { loadConfig } from "./infra/config.js";
import { makeStore } from "./infra/store.js";

/**
 * The composition root: the only place that names both a port and its
 * implementation. Nothing here touches the network or a file: the config is
 * read, and the database reached, on the first call that needs them, and a
 * missing setting is that call's `config` failure.
 *
 * The caller is the client of the request's bearer token; over stdio there is
 * no token and the client is `stdio`.
 */
export const buildDeps = (env: NodeJS.ProcessEnv = process.env): Deps => {
  const config = once(() => loadConfig(env["NOTES_CONFIG"]?.trim() || undefined));
  const store = makeStore(makePool(env), { listen: makeListener(env), eventRetentionMs: async () => (await config()).eventRetentionDays * 86_400_000 });
  return {
    config,
    store,
    client: () => requestContext.getStore()?.client ?? "stdio",
    now: () => new Date(),
    caughtUp: makeCatchUp(config, store),
  };
};

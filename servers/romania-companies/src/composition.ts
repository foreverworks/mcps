import { stateDirOf } from "@foreverworks/mcp-kit";

import type { Deps } from "./app/ports.js";
import { type AnafOptions, makeAnaf } from "./infra/anaf.js";
import { type BuildRunner, inChild } from "./infra/build/child.js";
import { type CatalogueOptions, makeCatalogue } from "./infra/catalogue.js";
import { makeData } from "./infra/data.js";
import { type Download, makeDownload } from "./infra/files.js";
import { makeRegistry, type Registry } from "./infra/registry.js";

/** Romania's calendar, whatever the host's zone. */
export const TIME_ZONE = "Europe/Bucharest";

export type BuildOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly stateDir?: string;
  readonly catalogue?: CatalogueOptions;
  readonly download?: Download;
  readonly runBuild?: BuildRunner;
  readonly anaf?: AnafOptions;
  readonly refresh?: boolean;
};

/**
 * The composition root: the only module naming both a port and what
 * implements it. Nothing here touches the network; the data is looked for
 * when the tools are first registered.
 */
export const buildDeps = ({ env = process.env, now = Date.now, stateDir, catalogue = {}, download, runBuild = inChild, anaf = {}, refresh = true }: BuildOptions = {}): { deps: Deps; registry: Registry } => {
  const dir = stateDir ?? stateDirOf(env, "romania-companies", "ROMANIA_COMPANIES_STATE_DIR");
  const data = makeData({ stateDir: dir, catalogue: makeCatalogue(catalogue), download: download ?? makeDownload(), runBuild, now, refresh });
  const deps: Deps = { data, anaf: makeAnaf(anaf), now, timeZone: TIME_ZONE };
  return { deps, registry: makeRegistry(data) };
};

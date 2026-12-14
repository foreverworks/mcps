import type { GetRoute, Live } from "@foreverworks/mcp-kit";

import type { Deps } from "../app/ports.js";
import { allows, rightOf } from "../domain/rights.js";
import { layerOfUri, updatedUris } from "../domain/events.js";
import { eventsRoute } from "./events.js";

/** The route a client streams or polls the feed on, below the MCP route. */
export const EVENTS_PATH = "/events";

/** The GET routes: `<mcp path>/events`. */
export const routesOf = (deps: Deps): readonly GetRoute[] => [{ path: EVENTS_PATH, handle: eventsRoute(deps) }];

/**
 * What the server adds to its HTTP listener: the feed's GET route, and the resource updates a 2026-07-28 client
 * subscribes to. A resource is a note (notes://<layer>/<path>), a folder (notes://<layer>/<folder>/) or a layer
 * (notes://<layer>/), and a change updates the note's own URI and each folder above it, so a client names the
 * breadth it wants. The store's one waiting connection starts with the first subscription and ends with the last.
 */
export const liveOf = (deps: Deps): Live => ({
  routes: routesOf(deps),
  updates: {
    start: (publish) =>
      deps.store.watch((events) => {
        for (const event of events) for (const uri of updatedUris(event)) publish(uri);
      }),
    mayHear: async (client, uri) => {
      const layer = layerOfUri(uri);
      if (layer === undefined) return false;
      return allows(rightOf(await deps.config(), client, layer), "read");
    },
  },
});

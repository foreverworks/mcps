import { empty, grantOf, intersect, normalisePath, type Scope, unrestricted } from "./scope.js";

/**
 * RAG_RIGHTS_FILE as read (infra/rights.ts): per client, the collections it reads and writes, the layers it sees
 * in notes collections and those it writes documents of, the folders under which it may name files by path, and
 * whether it administers the server. `["*"]` is every name, including ones made later.
 */
export type ClientRights = {
  readonly read: readonly string[];
  readonly write: readonly string[];
  readonly layers: readonly string[];
  /** The layers it may write documents of; absent: its `layers`. Never more than it sees, whatever it names. */
  readonly write_layers?: readonly string[] | undefined;
  /** Absolute folders under which it may name a file by its path; absent: none. */
  readonly paths?: readonly string[] | undefined;
  readonly admin: boolean;
};

export type Rights = { readonly clients: Readonly<Record<string, ClientRights>> };

/**
 * The scope of a client. Without a rights file every caller may do everything, as before rights existed; with
 * one, a client it does not name sees nothing. Writing a collection implies reading it (domain/scope.ts, readable).
 */
export const scopeFor = (rights: Rights | undefined, client: string): Scope => {
  if (rights === undefined) return unrestricted(client);
  if (!Object.hasOwn(rights.clients, client)) return empty(client);
  const r = rights.clients[client];
  if (r === undefined) return empty(client);
  const layers = grantOf(r.layers);
  return {
    client,
    read: grantOf(r.read),
    write: grantOf(r.write),
    layers,
    writeLayers: intersect(layers, grantOf(r.write_layers ?? r.layers)),
    paths: (r.paths ?? []).map((p) => normalisePath(p)),
    admin: r.admin,
  };
};

/** What health says of the rights: off without a file; on with one, and, to an administrator only, the clients it names (never a token). */
export const rightsReport = (rights: Rights | undefined, scope: Scope) =>
  rights === undefined ? { rights: "off" as const } : { rights: "on" as const, ...(scope.admin ? { clients: Object.keys(rights.clients).sort() } : {}) };

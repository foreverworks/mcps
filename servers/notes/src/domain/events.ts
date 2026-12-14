import { prefixProblem } from "./path.js";

/** What happened to a note. A note moved to a new path is `renamed` there, with the path it left in `fromPath`. */
export type EventKind = "created" | "updated" | "renamed" | "archived";

/** One change to one note, as the feed tells it. Metadata only: never the note's text. */
export type NoteEvent = {
  readonly seq: number;
  readonly layer: string;
  readonly path: string;
  /** The path a renamed note left; null for every other kind. */
  readonly fromPath: string | null;
  readonly version: number;
  readonly kind: EventKind;
  /** The client that made the change. */
  readonly actor: string;
  readonly at: string;
};

/** A topic is a filter, not an object: a layer, or one note of it, or the notes under a path prefix. */
export type Topic = { readonly layer: string; readonly path?: string; readonly prefix?: string };

/** The part of a topic that narrows within layers. */
export type Narrowing = { readonly path?: string | undefined; readonly prefix?: string | undefined };

/** Whether an event is for a note a topic names. A rename belongs to both the path it left and the path it reached. */
export const eventMatches = (event: Pick<NoteEvent, "path" | "fromPath">, narrowing: Narrowing): boolean => {
  const paths = event.fromPath === null ? [event.path] : [event.path, event.fromPath];
  if (narrowing.path !== undefined) return paths.includes(narrowing.path);
  if (narrowing.prefix !== undefined) return paths.some((p) => p.startsWith(narrowing.prefix ?? ""));
  return true;
};

/** Why a topic cannot be used, or undefined when it can. */
export const topicProblem = (topic: Topic): string | undefined => {
  if (topic.path !== undefined && topic.prefix !== undefined) return "a topic names a path or a prefix, not both";
  if (topic.path !== undefined && topic.path === "") return "the path is empty";
  return topic.prefix === undefined ? undefined : prefixProblem(topic.prefix);
};

/**
 * The text form of a topic, for a URL or a command line: `shared` (a layer),
 * `shared:notes/` (the notes under a folder: ends in /) or `shared:notes/a.md`
 * (one note). The layer name has no `:` or `/`, so the first `:` splits it.
 */
export const parseTopic = (text: string): Topic | { readonly problem: string } => {
  const colon = text.indexOf(":");
  const layer = colon < 0 ? text : text.slice(0, colon);
  if (layer === "") return { problem: "a topic starts with a layer name: shared, shared:notes/ or shared:notes/a.md" };
  if (colon < 0) return { layer };
  const rest = text.slice(colon + 1);
  const topic: Topic = rest === "" || rest.endsWith("/") ? { layer, prefix: rest } : { layer, path: rest };
  const problem = topicProblem(topic);
  return problem === undefined ? topic : { problem };
};

/** The text form of a topic (`parseTopic`'s inverse). */
export const topicText = (topic: Topic): string => (topic.path !== undefined ? `${topic.layer}:${topic.path}` : topic.prefix !== undefined && topic.prefix !== "" ? `${topic.layer}:${topic.prefix}` : topic.layer);

const SCHEME = "notes://";

const encode = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

/** The MCP resource URI of a note: notes://<layer>/<path>. */
export const noteUri = (layer: string, path: string): string => `${SCHEME}${layer}/${encode(path)}`;

/** The URI of a folder of a layer (a path ending in /), or of the layer itself (an empty path): what a client subscribes to for a prefix. */
export const folderUri = (layer: string, folder: string): string => `${SCHEME}${layer}/${encode(folder)}${folder === "" || folder.endsWith("/") ? "" : "/"}`;

/** The layer a resource URI of this server names, or undefined for any other URI. */
export const layerOfUri = (uri: string): string | undefined => {
  if (!uri.startsWith(SCHEME)) return undefined;
  const layer = uri.slice(SCHEME.length).split("/")[0];
  return layer === undefined || layer === "" ? undefined : layer;
};

/** The layer and path a note URI names (the path decoded), or undefined when it is not a note URI. */
export const parseNoteUri = (uri: string): { readonly layer: string; readonly path: string } | undefined => {
  const layer = layerOfUri(uri);
  if (layer === undefined) return undefined;
  const rest = uri.slice(SCHEME.length + layer.length + 1);
  if (rest === "" || rest.endsWith("/")) return undefined;
  try {
    return { layer, path: rest.split("/").map(decodeURIComponent).join("/") };
  } catch {
    return undefined;
  }
};

const ancestors = (path: string): string[] => {
  const folders: string[] = [""];
  let at = path.indexOf("/");
  while (at >= 0) {
    folders.push(path.slice(0, at + 1));
    at = path.indexOf("/", at + 1);
  }
  return folders;
};

/**
 * Every URI an event updates: the note, each folder above it and the layer
 * (for a rename, those of the old path too). A subscription names one URI
 * exactly, so a client that wants a folder subscribes to the folder's URI.
 */
export const updatedUris = (event: Pick<NoteEvent, "layer" | "path" | "fromPath">): readonly string[] => {
  const paths = event.fromPath === null ? [event.path] : [event.path, event.fromPath];
  const uris = new Set<string>();
  for (const path of paths) {
    uris.add(noteUri(event.layer, path));
    for (const folder of ancestors(path)) uris.add(folderUri(event.layer, folder));
  }
  return [...uris];
};

/** What the feed says of an event, as the tool, the stream and the long poll all answer it. */
export const eventView = (e: NoteEvent) => ({ seq: e.seq, layer: e.layer, path: e.path, from_path: e.fromPath, version: e.version, kind: e.kind, actor: e.actor, at: e.at });

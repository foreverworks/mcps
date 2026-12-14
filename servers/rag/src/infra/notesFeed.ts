import { Client, liveFetch, makeSseReader, readSecret, StreamableHTTPClientTransport } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { FeedMessage, NotePage, NotesFeed, NoteState } from "../app/follow/feed.js";
import { configError, fail } from "../domain/errors.js";
import type { FeedEvent } from "../domain/follow.js";

/** How long one call to the notes server may take. */
const CALL_TIMEOUT_MS = 30_000;
/** Notes per page of a listing, the most the server's `list` gives. */
const PAGE = 500;

const ChangeEvent = z.object({
  seq: z.number().int().min(0),
  layer: z.string(),
  path: z.string(),
  from_path: z.string().nullable(),
  version: z.number().int(),
  kind: z.enum(["created", "updated", "renamed", "archived"]),
  actor: z.string(),
  at: z.string(),
});

const Note = z.object({
  content: z.string(),
  sha256: z.string(),
  version: z.number().int(),
  archived: z.boolean(),
  updated_at: z.string(),
  type: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
});
const Listing = z.object({
  items: z.array(z.object({ path: z.string(), sha256: z.string(), version: z.number().int() })),
  next_cursor: z.number().int(),
  has_more: z.boolean(),
});
const Failure = z.object({ error: z.object({ kind: z.string(), message: z.string().optional() }) });

/** The notes server's own answer to a tool call: its JSON text, or the failure it describes. */
const answerOf = (tool: string, result: { readonly content?: unknown; readonly isError?: boolean | undefined }): unknown => {
  const block = Array.isArray(result.content) ? (result.content as { type?: string; text?: string }[]).find((c) => c.type === "text") : undefined;
  let body: unknown;
  try {
    body = JSON.parse(block?.text ?? "");
  } catch {
    throw new Error(`the notes server's ${tool} answered something that is not JSON`);
  }
  return body;
};

/** A notes server's feed address (its MCP address with /events) for one layer. */
export const eventsUrl = (base: string, layer: string): URL => {
  const url = new URL(`${base.replace(/\/+$/u, "")}/events`);
  url.searchParams.set("topic", layer);
  // The server leaves out the caller's own changes unless asked: a token that also writes notes still needs to hear them.
  url.searchParams.set("include_self", "1");
  return url;
};

/**
 * The notes server through its MCP endpoint (get and list, with the kit's client) and its change feed at
 * `<url>/events`, both with the bearer token read from `tokenFile` each time it is needed, so a token that is
 * replaced on disk is used from then on. Every request goes through the process's fetch, so MCP_EGRESS_ALLOW
 * applies to the notes server's host like any other.
 */
export const makeNotesFeed = (options: { readonly url: string; readonly tokenFile: string }): NotesFeed => {
  const token = async (): Promise<string> =>
    (await readSecret({ token_file: options.tokenFile }, { file: "token_file", value: "token" }, (message) => fail(configError(`the notes server's ${message}`, "RAG_FOLLOW_FILE")))) ?? "";

  let current: { readonly token: string; readonly client: Promise<Client> } | undefined;
  const clientFor = async (bearer: string): Promise<Client> => {
    if (current?.token === bearer) return current.client;
    const stale = current;
    const client = (async () => {
      const made = new Client({ name: "rag-follow", version: "1.0.0" });
      await made.connect(new StreamableHTTPClientTransport(new URL(options.url), { fetch: liveFetch, requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
      return made;
    })();
    current = { token: bearer, client };
    // A connection that cannot be made is not kept: the next call makes another.
    client.catch(() => {
      if (current?.client === client) current = undefined;
    });
    void stale?.client.then((c) => c.close()).catch(() => undefined);
    return client;
  };

  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const bearer = await token();
    const client = await clientFor(bearer);
    try {
      const result = await client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT_MS });
      const body = answerOf(name, result);
      if (result.isError === true) {
        const failure = Failure.safeParse(body);
        if (failure.success && failure.data.error.kind === "not_found") return { not_found: true };
        throw new Error(`the notes server's ${name} failed: ${failure.success ? `${failure.data.error.kind}: ${failure.data.error.message ?? ""}` : JSON.stringify(body).slice(0, 200)}`);
      }
      return body;
    } catch (thrown) {
      // A connection that broke is made again by the next call.
      if (current?.token === bearer) {
        const broken = current;
        current = undefined;
        void broken.client.then((c) => c.close()).catch(() => undefined);
      }
      throw thrown;
    }
  };

  return {
    open: async (layer, since, signal) => {
      const response = await liveFetch(eventsUrl(options.url, layer), {
        headers: { authorization: `Bearer ${await token()}`, accept: "text/event-stream", ...(since === undefined ? {} : { "last-event-id": String(since) }) },
        signal,
      });
      if (response.status === 410) {
        await response.body?.cancel().catch(() => undefined);
        return { gone: true };
      }
      if (!response.ok || response.body === null) {
        const detail = (await response.text().catch(() => "")).trim().slice(0, 200);
        throw new Error(`the notes server answered ${response.status}${detail === "" ? "" : `: ${detail}`}`);
      }
      const body = response.body as unknown as AsyncIterable<Uint8Array>;
      async function* messages(): AsyncGenerator<FeedMessage> {
        const reader = makeSseReader();
        const decoder = new TextDecoder();
        for await (const chunk of body) {
          for (const event of reader.push(decoder.decode(chunk, { stream: true }))) {
            if (event.event === "ready") {
              const cursor = Number(event.id ?? "");
              if (Number.isInteger(cursor)) yield { kind: "ready", cursor };
            } else if (event.event === "change") {
              let parsed: ReturnType<typeof ChangeEvent.safeParse>;
              try {
                parsed = ChangeEvent.safeParse(JSON.parse(event.data));
              } catch {
                continue;
              }
              if (parsed.success) yield { kind: "change", event: parsed.data satisfies FeedEvent };
            }
          }
        }
      }
      return { gone: false, messages: messages() };
    },

    get: async (layer, path): Promise<NoteState> => {
      const body = await call("get", { layer, path });
      if (typeof body === "object" && body !== null && "not_found" in body) return { found: false };
      const note = Note.parse(body);
      return {
        found: true,
        archived: note.archived,
        content: note.content,
        sha256: note.sha256,
        version: note.version,
        updatedAt: note.updated_at,
        ...(note.type == null ? {} : { type: note.type }),
        ...(note.name == null ? {} : { name: note.name }),
      };
    },

    list: async (layer, { prefix, since }): Promise<NotePage> => {
      const body = Listing.parse(await call("list", { layer, ...(prefix === "" ? {} : { prefix }), since, limit: PAGE }));
      return { items: body.items.map((i) => ({ path: i.path, sha256: i.sha256, version: i.version })), nextCursor: body.next_cursor, hasMore: body.has_more };
    },
  };
};

import { envPath, noteHandedBack, stateDirOf, storeStream } from "@foreverworks/mcp-kit";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pipeline, Readable } from "node:stream";
import { createGzip } from "node:zlib";

import type { Outbox } from "../app/ports.js";
import { fail } from "../domain/errors.js";

/**
 * Where export_collection writes: RAG_OUTBOX_DIR, else `outbox/` under the server's state folder
 * (RAG_STATE_DIR, the kit's default when unset). An export can be larger than memory should hold, so its lines
 * are gzipped as they are made and streamed to a temporary file that takes the name only when it is whole
 * (the kit's storeStream), group-readable (0640) like the other servers' outbox files, reported by path,
 * sha256 and size and linked in the call's result.
 */
export const makeOutbox = (env: NodeJS.ProcessEnv): Outbox => {
  const dir = envPath(env, "RAG_OUTBOX_DIR") ?? join(stateDirOf(env, "rag", "RAG_STATE_DIR"), "outbox");
  return {
    save: async (name, lines) => {
      await mkdir(dir, { recursive: true, mode: 0o750 });
      const path = join(dir, name);
      // What made the lines fail, kept: storeStream reports only that its source was interrupted.
      let cause: unknown;
      async function* watched(): AsyncIterable<Uint8Array> {
        try {
          for await (const line of lines) yield typeof line === "string" ? Buffer.from(line, "utf8") : line;
        } catch (thrown) {
          cause = thrown;
          throw thrown;
        }
      }
      // pipeline, not pipe: a failure of the lines destroys the gzip stream too, so the write ends instead of waiting.
      const gzip = pipeline(Readable.from(watched()), createGzip(), () => undefined);
      const stored = await storeStream(gzip, path, { maxBytes: Number.MAX_SAFE_INTEGER, mode: 0o640 });
      if (!stored.ok) {
        if (cause !== undefined) throw cause;
        return fail({ kind: "config", variable: "RAG_OUTBOX_DIR", message: `the export could not be written to ${dir} (${stored.reason})` });
      }
      noteHandedBack(path, stored.size);
      return { path, sha256: stored.sha256, size: stored.size };
    },
  };
};

import { createReadStream, createWriteStream } from "node:fs";
import { readFile, rename, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import { asAppError, fail } from "../domain/errors.js";
import { USER_AGENT } from "./catalogue.js";

/**
 * Files on disk: downloads streamed straight to a file (OD_FIRME is about
 * 700 MB, more than a JavaScript string can hold) and read back line by line.
 */

export type Download = (url: string, path: string) => Promise<void>;

/**
 * A download to `path`, through a temporary name so a broken one never looks
 * complete. Up to three tries; an hour at most per try, which data.gov.ro has
 * never needed (700 MB took under a minute on 2026-12-05).
 */
export const makeDownload =
  (fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init), sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Download =>
  async (url, path) => {
    const partial = `${path}.part`;
    let last: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetcher(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(3_600_000) });
        if (!response.ok || response.body === null) {
          await response.body?.cancel();
          const error = { kind: "api" as const, service: "data.gov.ro", status: response.status, message: `${url} answered ${response.status}` };
          if (response.status < 500 && response.status !== 429) return fail(error);
          last = error;
        } else {
          await pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), createWriteStream(partial));
          await rename(partial, path);
          return;
        }
      } catch (thrown) {
        if (asAppError(thrown) !== undefined) throw thrown;
        last = thrown;
      }
      await rm(partial, { force: true });
      if (attempt < 3) await sleep(attempt * 30_000);
    }
    const error = asAppError(last);
    return fail(error ?? { kind: "api", service: "data.gov.ro", status: 0, message: `${url}: ${last instanceof Error ? last.message : String(last)}` });
  };

/** Each line of a UTF-8 file, without its line ending or byte order mark. */
export async function* linesOf(path: string): AsyncGenerator<string> {
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  let first = true;
  for await (const raw of lines) {
    const line = first && raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    first = false;
    yield line.endsWith("\r") ? line.slice(0, -1) : line;
  }
}

/** A small text file whose encoding nobody states: UTF-8 when it is valid UTF-8, else Windows-1250, as the Ministry's column lists are. */
export const readTextGuessing = async (path: string): Promise<string> => {
  const bytes = await readFile(path);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^﻿/, "");
  } catch {
    return new TextDecoder("windows-1250").decode(bytes);
  }
};

/** The first bytes of a file as text, to tell what it holds. */
export const headOf = async (path: string, bytes = 4096): Promise<string> => {
  const stream = createReadStream(path, { start: 0, end: bytes - 1 });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return new TextDecoder("windows-1250").decode(Buffer.concat(chunks)).replace(/^﻿|^ï»¿/, "");
};

import { callSignal } from "@foreverworks/mcp-kit";
import { readFile } from "node:fs/promises";

import type { Extractor } from "../app/ports.js";
import { configError, describeFailure, fail, type AppError } from "../domain/errors.js";
import { AppErrorSchema, ExtractedSchema, HEADER, ToolsSchema } from "./extractWire.js";

export type RemoteExtractorOptions = {
  /** RAG_EXTRACT_URL: the sidecar's base URL. */
  readonly url: string;
  /** RAG_EXTRACT_TOKEN_FILE: the file holding the bearer token. */
  readonly tokenFile: string | undefined;
  /** A call's deadline: OCR of a long scan takes minutes. */
  readonly timeoutMs: number;
};

const VARIABLE = "RAG_EXTRACT_URL";

/**
 * An Extractor that sends each file to the extractor sidecar (src/extractor.ts) instead of running the parsers in
 * this process. Nothing is opened here: the token file is read on each call, so a rotated token needs no restart,
 * and a missing setting fails the call that needs it, naming it. A sidecar that cannot be reached is an `extract`
 * failure naming RAG_EXTRACT_URL; one that answers with one of our errors passes it on unchanged.
 */
export const makeRemoteExtractor = ({ url, tokenFile, timeoutMs }: RemoteExtractorOptions): Extractor => {
  const base = url.trim().replace(/\/+$/u, "");
  const unreachable = (path: string, why: string): never => fail({ kind: "extract", tool: VARIABLE, message: `the extractor at ${base}${path} (${VARIABLE}) did not answer: ${why}` });

  const token = async (): Promise<string> => {
    if (tokenFile === undefined || tokenFile.trim() === "") return fail(configError("RAG_EXTRACT_TOKEN_FILE is not set: the file holding the bearer token of the extractor at RAG_EXTRACT_URL", "RAG_EXTRACT_TOKEN_FILE"));
    const text = await readFile(tokenFile, "utf8").catch((cause: unknown) =>
      fail(configError(`RAG_EXTRACT_TOKEN_FILE names ${tokenFile}, which cannot be read (${(cause as NodeJS.ErrnoException).code ?? "error"})`, "RAG_EXTRACT_TOKEN_FILE")),
    );
    return text.trim() === "" ? fail(configError(`RAG_EXTRACT_TOKEN_FILE names ${tokenFile}, which is empty`, "RAG_EXTRACT_TOKEN_FILE")) : text.trim();
  };

  const send = async (path: string, init: { readonly method: "GET" | "POST"; readonly headers?: Record<string, string>; readonly body?: Buffer }): Promise<unknown> => {
    const bearer = await token();
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${base}${path}`, {
        method: init.method,
        headers: { authorization: `Bearer ${bearer}`, ...init.headers },
        ...(init.body === undefined ? {} : { body: new Uint8Array(init.body) }),
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...[callSignal()].filter((s): s is AbortSignal => s !== undefined)]),
      });
      text = await response.text();
    } catch (thrown) {
      return unreachable(path, thrown instanceof Error ? (thrown.cause instanceof Error ? `${thrown.message}: ${thrown.cause.message}` : thrown.message) : String(thrown));
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (response.ok) return json === undefined ? fail({ kind: "extract", tool: VARIABLE, message: `the extractor at ${base}${path} answered something that is not JSON` }) : json;
    const carried = AppErrorSchema.safeParse((json as { error?: unknown } | undefined)?.error);
    if (carried.success) return fail(carried.data);
    const refused: AppError =
      response.status === 401 || response.status === 403
        ? configError(`the extractor at ${base} refused the token in RAG_EXTRACT_TOKEN_FILE`, "RAG_EXTRACT_TOKEN_FILE")
        : { kind: "extract", tool: VARIABLE, message: `the extractor at ${base}${path} answered ${response.status}: ${text.slice(0, 200)}` };
    return fail(refused);
  };

  return {
    extract: async (file, options) => {
      const body = await send("/extract", {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          [HEADER.name]: encodeURIComponent(file.name),
          [HEADER.kind]: JSON.stringify(file.kind),
          [HEADER.language]: options.language,
          [HEADER.ocr]: String(options.ocr),
        },
        body: file.bytes,
      });
      const parsed = ExtractedSchema.safeParse(body);
      return parsed.success ? parsed.data : fail({ kind: "extract", tool: VARIABLE, message: `the extractor at ${base} answered something that is not an extraction (${parsed.error.issues[0]?.message ?? "bad shape"})` });
    },
    // health lists these: a sidecar that cannot be reached is reported as a missing tool, never thrown.
    tools: async () => {
      try {
        const parsed = ToolsSchema.safeParse(await send("/tools", { method: "GET" }));
        return parsed.success ? parsed.data : { extractor: `missing (the extractor at ${base} answered something that is not a tool list)` };
      } catch (thrown) {
        return { extractor: `missing (${describeFailure(thrown)})` };
      }
    },
  };
};

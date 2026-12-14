import { z } from "zod";

import type { Extracted } from "../app/ports.js";
import type { AppError } from "../domain/errors.js";
import type { Kind } from "../domain/kinds.js";

/**
 * The wire between the server and the extractor sidecar (src/extractor.ts), shared by both ends.
 *
 *   POST /extract   Authorization: Bearer <token>, Content-Type: application/octet-stream, the file's bytes as the body
 *                   X-Rag-Name      the file's name, percent-encoded (its extension is what pandoc and tesseract read)
 *                   X-Rag-Kind      the file's Kind as JSON, e.g. {"kind":"pandoc","from":"docx"}
 *                   X-Rag-Language  the OCR language (Tesseract codes)
 *                   X-Rag-Ocr       "true" or "false"
 *                   200 -> the Extracted, as JSON
 *   GET  /tools     Authorization: Bearer <token>; 200 -> {"<tool>": "<version or why it is missing>"}
 *   GET  /healthz   no token; 200 "ok" while the process serves (for a container's own health check)
 *
 * A failure is `{"error": <AppError>}` with the status of its kind: 401 (token), 413 (over the size limit),
 * 422 (extract, input), 500 (anything else), so a caller sees the failure it would have had in process.
 */
export const HEADER = { name: "x-rag-name", kind: "x-rag-kind", language: "x-rag-language", ocr: "x-rag-ocr" } as const;

const KindSchema: z.ZodType<Kind> = z.union([
  z.object({ kind: z.literal("pdf") }).strict(),
  z.object({ kind: z.literal("image") }).strict(),
  z.object({ kind: z.literal("pandoc"), from: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("markdown") }).strict(),
  z.object({ kind: z.literal("text") }).strict(),
]);

export const parseKind = (raw: string | undefined): Kind | undefined => {
  if (raw === undefined) return undefined;
  try {
    const parsed = KindSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

export const ExtractedSchema: z.ZodType<Extracted> = z.object({
  sections: z.array(z.object({ location: z.string(), text: z.string() })),
  pages: z.number().int().nonnegative().optional(),
  ocrPages: z.number().int().nonnegative().optional(),
  warnings: z.array(z.string()),
  complete: z.boolean(),
});

export const ToolsSchema = z.record(z.string(), z.string());

/** Every AppError kind, so an error read off the wire is only passed on when it is one of ours. */
export const AppErrorSchema: z.ZodType<AppError> = z.union([
  z.object({ kind: z.literal("config"), variable: z.string().optional(), message: z.string() }),
  z.object({ kind: z.literal("input"), message: z.string() }),
  z.object({ kind: z.literal("not_found"), message: z.string() }),
  z.object({ kind: z.literal("database"), message: z.string(), code: z.string().optional() }),
  z.object({ kind: z.literal("model"), endpoint: z.enum(["embed", "rerank"]), message: z.string(), status: z.number().optional(), unreachable: z.literal(true).optional() }),
  z.object({ kind: z.literal("provider"), provider: z.string(), reason: z.enum(["quota", "auth", "rate_limited", "unreachable", "rejected"]), message: z.string(), status: z.number().optional() }),
  z.object({ kind: z.literal("extract"), tool: z.string(), message: z.string() }),
  z.object({ kind: z.literal("mismatch"), message: z.string() }),
]) as z.ZodType<AppError>;

export const statusOf = (error: AppError): number => (error.kind === "extract" || error.kind === "input" ? 422 : 500);

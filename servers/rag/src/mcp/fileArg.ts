import type { FileSource, InputFiles } from "@foreverworks/mcp-kit";
import { z } from "zod";

/**
 * A file argument in the kit's shape, given one of two byte-exact ways: `{ path }`,
 * a file in the server's roots (optionally with its `sha256`, then checked), or
 * `{ content_base64, sha256, filename }`, which is what a file-sending script
 * puts at an argument. The sentences come from the reader, so what a tool says
 * and what it accepts cannot differ.
 */
export const fileArg = (what: string, files: InputFiles) =>
  z
    .object({
      path: z.string().optional().describe(`${files.where}. Read byte for byte.`),
      content_base64: z.string().optional().describe("The file's bytes as standard base64, as a script that read the file wrote them. Needs sha256."),
      sha256: z
        .string()
        .optional()
        .describe("Hex SHA-256 of the source file, as sha256sum prints it: required with content_base64, checked with path. A mismatch fails as checksum_mismatch and nothing is stored."),
      filename: z.string().optional(),
    })
    .describe(`${what}: { path } or { content_base64, sha256 }. ${files.help} With rights on, a client that is not an administrator gives a path only inside the folders its rights list (paths), and sends any other file's bytes.`);

export type FileArg = {
  readonly path?: string | undefined;
  readonly content_base64?: string | undefined;
  readonly sha256?: string | undefined;
  readonly filename?: string | undefined;
};

/** The argument as the reader takes it. */
export const fileSourceOf = (arg: FileArg): FileSource => ({ path: arg.path, contentBase64: arg.content_base64, sha256: arg.sha256, name: arg.filename });

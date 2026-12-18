import { createReadStream } from "node:fs";

import type { AndroidDrivePort } from "../app/ports.js";
import { fail, hostError } from "../domain/errors.js";
import { openService, readAll, type Stream } from "./stream.js";

/** The most a screenshot may be: a 4K screen's PNG is a few MiB. */
const SCREEN_MAX_BYTES = 32 * 1024 * 1024;

/** The first bytes of every PNG. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const failed = (where: string, message: string): never => fail(hostError(where, message));

/**
 * The two device operations a Maestro run needs besides Maestro itself, over adb's `exec:` service (a raw
 * byte stream, so a PNG and an APK pass unharmed, which `shell:` does not guarantee): the screen, and an
 * install streamed to the package manager (`cmd package install -S <size>`, which reads exactly that many
 * bytes, as `adb install` does on a device that has `cmd`).
 */
export const makeAndroidDrive = (): AndroidDrivePort => ({
  screencap: async (reach, timeoutMs) => {
    const stream = await openService(reach, "exec:screencap -p", timeoutMs);
    const bytes = await readAll(stream, SCREEN_MAX_BYTES)
      .catch((e: unknown) => failed("screencap", String((e as Error).message ?? e)))
      .finally(() => stream.close());
    if (bytes.length < PNG.length || !bytes.subarray(0, PNG.length).equals(PNG)) return failed("screencap", `the device did not answer with a PNG (${bytes.length} bytes: ${JSON.stringify(bytes.subarray(0, 80).toString("utf8"))})`);
    return bytes;
  },

  install: async (reach, file, size, options) => {
    const stream = await openService(reach, `exec:cmd package install -S ${size} -r -t${options.grantPermissions ? " -g" : ""}`, options.timeoutMs);
    try {
      const sent = await send(stream, file);
      const said = (await readAll(stream, 64 * 1024).catch((e: unknown) => failed("install", String((e as Error).message ?? e)))).toString("utf8").trim();
      // The package manager's own words win: a write that failed because it had already refused the package says why in its answer.
      if (/^Success\b/m.test(said)) return said;
      return failed("install", said === "" ? (sent ?? "the device sent no answer") : said.split("\n").slice(-3).join(" | ").slice(0, 400));
    } finally {
      stream.close();
    }
  },
});

/** The file's bytes into the stream; the error text of a write that failed, which the device's own answer may explain better. */
const send = async (stream: Stream, file: string): Promise<string | undefined> => {
  try {
    for await (const chunk of createReadStream(file, { highWaterMark: 256 * 1024 })) await stream.write(chunk as Buffer);
    return undefined;
  } catch (e) {
    return String((e as Error).message ?? e);
  }
};

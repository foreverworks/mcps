import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getOnly, itemOf, makeReplicaDrive, makeStreamer } from "../../../src/drive/replica/sync/api.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "replica-api-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const tokens = () => {
  const seen = { get: 0, force: 0 };
  return { seen, tokens: { get: async () => (seen.get++, "old"), force: async () => (seen.force++, "new") } };
};

describe("the sync's Drive client", () => {
  it("sends GET and nothing else", async () => {
    const methods: string[] = [];
    const request = async <T>(_url: string, spec?: { method?: string }): Promise<T> => {
      methods.push(spec?.method ?? "?");
      return { id: "r", startPageToken: "1", files: [], changes: [] } as T;
    };
    const drive = makeReplicaDrive(getOnly(request as never), async () => ({ bytes: 0, sha256: "", md5: "" }));
    await drive.rootId();
    await drive.startPageToken();
    await drive.listPage();
    await drive.changes("1");
    await drive.exportBytes("x", "text/markdown");
    expect(new Set(methods)).toEqual(new Set(["GET"]));
    expect(Object.keys(drive).sort()).toEqual(["changes", "downloadTo", "exportBytes", "listPage", "rootId", "startPageToken"]);
  });

  it("reads trashed items and shared-drive items as gone", () => {
    expect(itemOf({ id: "a", name: "a", mimeType: "text/plain", trashed: true })).toBeNull();
    expect(itemOf({ id: "a", name: "a", mimeType: "text/plain", driveId: "shared" } as never)).toBeNull();
    expect(itemOf({ id: "a", name: "a", mimeType: "text/plain", size: "3", md5Checksum: "m" })).toMatchObject({ size: 3, md5: "m", sha256: null, parents: [] });
  });

  it("streams a download to a file, hashed, renewing a refused token and retrying a 5xx", async () => {
    const { seen, tokens: t } = tokens();
    const answers = [new Response("", { status: 401 }), new Response(JSON.stringify({ error: { message: "later" } }), { status: 503 }), new Response("file body")];
    const auth: string[] = [];
    const stream = makeStreamer(t, {
      fetchImpl: (async (_url: string, init: RequestInit) => {
        auth.push((init.headers as Record<string, string>)["Authorization"] ?? "");
        return answers.shift() as Response;
      }) as typeof fetch,
      sleep: async () => undefined,
    });
    const file = join(dir, "out");
    const got = await stream("https://example.test/x", file);
    expect(await readFile(file, "utf8")).toBe("file body");
    expect(got).toEqual({
      bytes: 9,
      sha256: createHash("sha256").update("file body").digest("hex"),
      md5: createHash("md5").update("file body").digest("hex"),
    });
    expect(auth).toEqual(["Bearer old", "Bearer new", "Bearer old"]);
    expect(seen.force).toBe(1);
  });

  it("fails on a refusal that waiting will not change", async () => {
    const stream = makeStreamer(tokens().tokens, {
      fetchImpl: (async () => new Response(JSON.stringify({ error: { errors: [{ reason: "notFound" }] } }), { status: 404 })) as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    await expect(stream("https://example.test/x", join(dir, "out"))).rejects.toMatchObject({ error: { kind: "api", status: 404, reason: "notFound" } });
  });
});

/** The parsed-page cache (src/app/documents.ts): freshness, size, sharing and failure. */
import { describe, expect, it } from "vitest";

import { makeDocuments, NOT_FOUND_KEPT_MS } from "../src/app/documents.js";
import type { Deps, FetchedPage, PortalPort } from "../src/app/ports.js";
import { asAppError, fail, drift, notFound } from "../src/domain/errors.js";
import type { LegalDocument } from "../src/domain/types.js";

/** The kind of failure a read ends in; "none" when it answers. */
const kindOf = async (read: Promise<unknown>): Promise<string> => {
  try {
    await read;
    return "none";
  } catch (thrown) {
    return asAppError(thrown)?.kind ?? "untagged";
  }
};

const docOf = (docId: number, html: string): LegalDocument => ({
  docId,
  title: html,
  form: { kind: "basic" },
  versions: [],
  preamble: "",
  outline: [],
  articles: [],
  points: [],
  annexes: [],
});

type Kit = {
  readonly documents: ReturnType<typeof makeDocuments>;
  readonly fetched: number[];
  readonly parsed: number[];
  readonly advance: (ms: number) => void;
  /** Settles the pages waiting, in the order they were asked. */
  readonly release: () => void;
};

const kit = (options: { readonly freshMs?: number; readonly keep?: number; readonly gate?: boolean; readonly page?: (docId: number, n: number) => Promise<string> | string; readonly parse?: (html: string, docId: number) => LegalDocument } = {}): Kit => {
  let clock = 5_000;
  const fetched: number[] = [];
  const parsed: number[] = [];
  const waiting: (() => void)[] = [];
  const portal: PortalPort = {
    search: () => Promise.reject(new Error("not used")),
    ping: () => Promise.resolve(),
    page: async (docId): Promise<FetchedPage> => {
      fetched.push(docId);
      if (options.gate) await new Promise<void>((resolve) => waiting.push(resolve));
      const html = await (options.page?.(docId, fetched.length) ?? `<html>${docId} v${fetched.length}</html>`);
      return { docId, html, fetchedAt: clock };
    },
  };
  const deps: Deps = { portal, now: () => clock, freshMs: options.freshMs ?? 60_000, keep: options.keep ?? 3 };
  const parse = options.parse ?? ((html, docId) => (parsed.push(docId), docOf(docId, html)));
  return { documents: makeDocuments(deps, parse), fetched, parsed, advance: (ms) => void (clock += ms), release: () => waiting.splice(0).forEach((resolve) => resolve()) };
};

describe("makeDocuments", () => {
  it("fetches, parses and answers with the page's fetch time", async () => {
    const k = kit();
    const read = await k.documents.read(7);
    expect(read).toEqual({ doc: docOf(7, "<html>7 v1</html>"), fetchedAt: 5_000 });
    expect(k.fetched).toEqual([7]);
  });

  it("serves a page again without fetching while it is younger than freshMs", async () => {
    const k = kit({ freshMs: 60_000 });
    const first = await k.documents.read(7);
    k.advance(59_999);
    expect(await k.documents.read(7)).toBe(first);
    expect(k.fetched).toEqual([7]);
    expect(k.parsed).toEqual([7]);
  });

  it("fetches again once the page is as old as freshMs, counting from its fetch and not its last read", async () => {
    const k = kit({ freshMs: 60_000 });
    await k.documents.read(7);
    k.advance(40_000);
    await k.documents.read(7);
    k.advance(20_000);
    const again = await k.documents.read(7);
    expect(k.fetched).toEqual([7, 7]);
    expect(again.doc.title).toBe("<html>7 v2</html>");
    expect(again.fetchedAt).toBe(65_000);
  });

  it("fetches again when asked for a fresh one, and keeps the new page", async () => {
    const k = kit();
    await k.documents.read(7);
    const fresh = await k.documents.read(7, { fresh: true });
    expect(fresh.doc.title).toBe("<html>7 v2</html>");
    expect((await k.documents.read(7)).doc.title).toBe("<html>7 v2</html>");
    expect(k.fetched).toEqual([7, 7]);
  });

  it("keeps at most `keep` pages and drops the one read longest ago", async () => {
    const k = kit({ keep: 2 });
    await k.documents.read(1);
    await k.documents.read(2);
    await k.documents.read(1); // 1 is now the more recent
    await k.documents.read(3); // drops 2
    expect(k.fetched).toEqual([1, 2, 3]);
    await k.documents.read(1);
    expect(k.fetched).toEqual([1, 2, 3]);
    await k.documents.read(2);
    expect(k.fetched).toEqual([1, 2, 3, 2]);
    await k.documents.read(3); // 3 was dropped by 2 coming back (1 was read after 3)
    expect(k.fetched).toEqual([1, 2, 3, 2, 3]);
  });

  it("keeps at least one page whatever `keep` says", async () => {
    const k = kit({ keep: 0 });
    await k.documents.read(1);
    await k.documents.read(1);
    expect(k.fetched).toEqual([1]);
  });

  it("shares one fetch between reads of one id that overlap, a fresh read included", async () => {
    const k = kit({ gate: true });
    const reads = [k.documents.read(7), k.documents.read(7), k.documents.read(7, { fresh: true })];
    await Promise.resolve();
    expect(k.fetched).toEqual([7]);
    k.release();
    const [a, b, c] = await Promise.all(reads);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(k.parsed).toEqual([7]);
  });

  it("fetches different ids side by side", async () => {
    const k = kit({ gate: true });
    const both = Promise.all([k.documents.read(1), k.documents.read(2)]);
    await Promise.resolve();
    expect(k.fetched).toEqual([1, 2]);
    k.release();
    await both;
  });

  it("does not keep a failed fetch: every waiting read fails, the next one tries again", async () => {
    let calls = 0;
    const k = kit({
      gate: true,
      page: () => {
        calls += 1;
        return calls === 1 ? fail({ kind: "api", status: 503, message: "the portal did not answer" }) : "<html>ok</html>";
      },
    });
    const waiting = [k.documents.read(7), k.documents.read(7)];
    const settled = Promise.allSettled(waiting);
    await Promise.resolve();
    k.release();
    const results = await settled;
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    const retry = k.documents.read(7);
    await Promise.resolve();
    k.release();
    expect((await retry).doc.title).toBe("<html>ok</html>");
    expect(k.fetched).toEqual([7, 7]);
  });

  it("does not keep a page that fails to parse", async () => {
    let attempts = 0;
    const k = kit({
      parse: (html, docId) => {
        attempts += 1;
        return attempts === 1 ? fail(drift("not a document page")) : docOf(docId, html);
      },
    });
    await expect(k.documents.read(7)).rejects.toMatchObject({ [Symbol.for("foreverworks.legislatie.appError")]: true });
    expect((await k.documents.read(7)).doc.docId).toBe(7);
    expect(k.fetched).toEqual([7, 7]);
  });

  it("rejects a fresh read that fails, never answering it from the kept page, and keeps the old page for the next plain read", async () => {
    let calls = 0;
    const k = kit({ page: () => (++calls === 2 ? fail(drift("changed")) : `<html>v${calls}</html>`) });
    const first = await k.documents.read(7);
    await expect(k.documents.read(7, { fresh: true })).rejects.toBeDefined();
    expect(await k.documents.read(7)).toBe(first);
  });

  it("remembers an id the portal does not have for ten minutes, so each read does not cost the portal's whole retry round", async () => {
    const k = kit({ page: () => fail(notFound("no such document")) });
    expect(await kindOf(k.documents.read(9))).toBe("not_found");
    k.advance(NOT_FOUND_KEPT_MS - 1);
    expect(await kindOf(k.documents.read(9))).toBe("not_found");
    expect(k.fetched).toEqual([9]);
    k.advance(1);
    expect(await kindOf(k.documents.read(9))).toBe("not_found");
    expect(k.fetched).toEqual([9, 9]);
  });

  it("asks the portal again for a fresh read of a remembered missing id, and forgets it once the page exists", async () => {
    let calls = 0;
    const k = kit({ page: () => (++calls === 1 ? fail(notFound("no such document")) : "<html>now here</html>") });
    expect(await kindOf(k.documents.read(9))).toBe("not_found");
    expect((await k.documents.read(9, { fresh: true })).doc.title).toBe("<html>now here</html>");
    expect((await k.documents.read(9)).doc.title).toBe("<html>now here</html>");
    expect(k.fetched).toEqual([9, 9]);
  });

  it("does not remember a failure that is not a missing id", async () => {
    let calls = 0;
    const k = kit({ page: () => (++calls === 1 ? fail({ kind: "api", status: 503, message: "the portal did not answer" }) : "<html>ok</html>") });
    expect(await kindOf(k.documents.read(9))).toBe("api");
    expect((await k.documents.read(9)).doc.title).toBe("<html>ok</html>");
  });
});

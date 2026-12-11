/**
 * Live check of the codes table (src/domain/acts.ts): fetches the page of every
 * code from the Portal Legislativ, once each, and compares the heading the
 * page gives the act with the table's `title`. Run it by hand, never in CI:
 * it makes one request per code (about twelve, several MB each, one every two
 * seconds, so about a minute), and the portal is a public service.
 *
 *   npx tsx scripts/check-codes.ts            every code
 *   npx tsx scripts/check-codes.ts cod-civil  the codes named, by key
 *
 * Prints one line per code (key, document id, size, time, the heading read) and
 * exits 1 when a page cannot be fetched or its heading is not the expected
 * one: the id then points at another act (the portal renumbered) or the page
 * has changed shape.
 */
import { CODES, foldName } from "../src/domain/acts.js";
import { asAppError } from "../src/domain/errors.js";
import { makePortal } from "../src/infra/portal.js";

const collapse = (text: string): string => text.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

/** The act's heading on its page: the text of the first `S_DEN` element. */
export const headingOf = (html: string): string | undefined => {
  const raw = /<span[^>]*class="S_DEN"[^>]*>([\s\S]*?)<\/span>/.exec(html)?.[1];
  return raw === undefined ? undefined : collapse(raw);
};

if (process.argv[1]?.endsWith("check-codes.ts")) {
  const wanted = process.argv.slice(2);
  const unknown = wanted.filter((key) => !CODES.some((c) => c.key === key));
  if (unknown.length > 0) {
    console.error(`no such code: ${unknown.join(", ")}; the keys are ${CODES.map((c) => c.key).join(", ")}`);
    process.exit(2);
  }
  // One request every two seconds, one at a time.
  const portal = makePortal(Date.now, { pace: { ratePerSec: 0.5, burst: 1 } });
  let failures = 0;
  for (const code of CODES.filter((c) => wanted.length === 0 || wanted.includes(c.key))) {
    const started = Date.now();
    try {
      const { html } = await portal.page(code.docId);
      const heading = headingOf(html);
      const ok = heading !== undefined && foldName(heading).startsWith(foldName(code.title));
      if (!ok) failures += 1;
      console.log(`${ok ? "ok  " : "FAIL"} ${code.key} ${code.docId} ${(html.length / 1e6).toFixed(2)} MB ${Date.now() - started} ms heading: ${heading ?? "(none)"}${ok ? "" : ` | expected: ${code.title}`}`);
    } catch (thrown) {
      failures += 1;
      console.log(`FAIL ${code.key} ${code.docId} ${JSON.stringify(asAppError(thrown) ?? String(thrown))}`);
    }
  }
  console.log(failures === 0 ? "all codes verified" : `${failures} code(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

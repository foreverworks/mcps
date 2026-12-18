import { summaryFrom, type ToolPolicy } from "@foreverworks/mcp-kit";
import { z } from "zod";

/**
 * Every tool, classified (packages/mcp-kit, policy.ts).
 *
 * - read: health, the reviews, TestFlight feedback and a crash log (saved to
 *   the server's outbox, nothing in the store changes).
 * - write: a reply to a review. It is public, under the developer's name, and
 *   no money moves, so each is marked `confirm`: a deployment that sets
 *   MCP_CONFIRM has a person see the store, the review and the package of a Play
 *   review, whether it replaces an existing reply and as much of the text as the
 *   line holds before it is published. Each sets the review's one reply, and the
 *   same text again sends nothing, so both are idempotent (a test calls each
 *   twice).
 */

/** The 300 characters the guard allows, less the service name and ": " it puts in front, and a little to spare. */
const LINE_CHARS = 284;
const EXCERPT_MIN = 40;

/** The first words of a reply on one line: as many as the line has room for, marked with an ellipsis when cut. */
const excerpt = (text: string, room: number): string => {
  const oneLine = text.replace(/\s+/g, " ").trim();
  const max = Math.max(EXCERPT_MIN, room);
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
};

/** What the line says before the reply's text: the store, the review, the Play package and whether it replaces a reply. */
const replyLine = (store: string) =>
  summaryFrom(z.object({ review: z.string(), text: z.string(), package: z.string().optional(), replace: z.boolean().optional() }), (a) => {
    const where = store === "Google Play" ? ` (package ${a.package === undefined || a.package === "" ? "the server's own" : a.package})` : "";
    const head = `publish a public reply to ${store} review ${a.review}${where}${a.replace === true ? ", replacing the existing reply" : ""}: "`;
    return `${head}${excerpt(a.text, LINE_CHARS - head.length - 1)}"`;
  });

export const POLICY: ToolPolicy = {
  health: { access: "read" },
  list_app_store_reviews: { access: "read" },
  list_play_reviews: { access: "read" },
  list_testflight_feedback: { access: "read" },
  get_testflight_crash_log: { access: "read" },
  reply_app_store_review: { access: "write", confirm: true, idempotent: true, summary: replyLine("App Store") },
  reply_play_review: { access: "write", confirm: true, idempotent: true, summary: replyLine("Google Play") },
};

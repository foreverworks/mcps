import { summaryFrom, type ToolPolicy } from "@foreverworks/mcp-kit";
import { z } from "zod";

/**
 * Every tool, classified (packages/mcp-kit, policy.ts).
 *
 * - read: health, the reviews, TestFlight feedback and a crash log (saved to
 *   the server's outbox, nothing in the store changes).
 * - write: a reply to a review. It is public, under the developer's name, and
 *   no money moves, so each is marked `confirm`: a deployment that sets
 *   MCP_CONFIRM has a person see the store, the review and the first words of
 *   the reply before it is published. Each sets the review's one reply, and the
 *   same text again sends nothing, so both are idempotent (a test calls each
 *   twice).
 */

const TEXT_CHARS = 120;

/** The first words of a reply, on one line, cut where the line says so. */
const excerpt = (text: string): string => {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= TEXT_CHARS ? oneLine : `${oneLine.slice(0, TEXT_CHARS)}…`;
};

const replyLine = (store: string) =>
  summaryFrom(z.object({ review: z.string(), text: z.string() }), (a) => `publish a public reply to ${store} review ${a.review}: "${excerpt(a.text)}"`);

export const POLICY: ToolPolicy = {
  health: { access: "read" },
  list_app_store_reviews: { access: "read" },
  list_play_reviews: { access: "read" },
  list_testflight_feedback: { access: "read" },
  get_testflight_crash_log: { access: "read" },
  reply_app_store_review: { access: "write", confirm: true, idempotent: true, summary: replyLine("App Store") },
  reply_play_review: { access: "write", confirm: true, idempotent: true, summary: replyLine("Google Play") },
};

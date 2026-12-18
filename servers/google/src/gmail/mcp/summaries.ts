import { summaryFrom } from "@foreverworks/mcp-kit";
import { z } from "zod";

import { recipients } from "../app/usecases/compose.js";

/**
 * The one line a person reads before a mail leaves (the policy's `summary`,
 * packages/mcp-kit policy.ts): the account it goes out from, who receives it
 * and its subject, computed with the same recipient reader the send uses. A
 * recipient list is never cut short: past a few addresses the count says how
 * many more there are, and the Bcc list is named on its own.
 */

const SHOWN = 3;
/** The line stays under the 300 characters the policy allows, plus the server name the guard puts in front: the subject gets what the rest leaves. */
const LINE_CHARS = 280;
const SUBJECT_MIN = 20;

const clip = (text: string, max: number): string => {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
};

const list = (label: string, entries: readonly string[] | undefined): string => {
  const emails = recipients(entries, label).map((a) => a.email);
  if (emails.length === 0) return "";
  const shown = emails.slice(0, SHOWN).join(", ");
  return `${label} ${shown}${emails.length > SHOWN ? ` and ${emails.length - SHOWN} more` : ""}`;
};

const addressing = (a: { readonly to?: string[] | undefined; readonly cc?: string[] | undefined; readonly bcc?: string[] | undefined }): string =>
  [list("to", a.to), list("cc", a.cc), list("bcc", a.bcc)].filter((part) => part !== "").join("; ");

const withSubject = (head: string, subject: string | undefined): string => {
  if (subject === undefined || subject.trim() === "") return `${head}, with no subject`;
  const room = Math.max(SUBJECT_MIN, LINE_CHARS - head.length - ', with subject ""'.length);
  return `${head}, with subject "${clip(subject, room)}"`;
};

const outbox = (account: string, from: string | undefined): string => `account ${account}${from === undefined || from === "" ? "" : ` (as ${from})`}`;

const composed = {
  account: z.string(),
  to: z.array(z.string()).optional(),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  subject: z.string().optional(),
  from: z.string().optional(),
};

/** send_message: a new mail goes out now. */
export const sendMessageLine = summaryFrom(z.object(composed), (a) => {
  const who = addressing(a);
  return withSubject(`send an email from ${outbox(a.account, a.from)}${who === "" ? " to nobody listed" : ` ${who}`}`, a.subject);
});

/** reply with send: true. Without `to` the recipients are the ones Gmail's own Reply picks. */
export const replyLine = summaryFrom(z.object({ ...composed, message_id: z.string(), reply_all: z.boolean().optional() }), (a) => {
  const who = addressing(a);
  const target = who === "" ? `the sender${a.reply_all === true ? " and everyone on the original" : ""} of message ${a.message_id}` : who;
  const head = `send a reply from ${outbox(a.account, a.from)} to ${target}`;
  return a.subject === undefined ? head : withSubject(head, a.subject);
});

/** forward with send: true. */
export const forwardLine = summaryFrom(z.object({ ...composed, message_id: z.string() }), (a) => {
  const who = addressing(a);
  const head = `send message ${a.message_id} forwarded from ${outbox(a.account, a.from)}${who === "" ? " to nobody listed" : ` ${who}`}`;
  return a.subject === undefined ? head : withSubject(head, a.subject);
});

/** send_draft: the draft's own recipients are not read here, so the line names the draft. */
export const sendDraftLine = summaryFrom(z.object({ account: z.string(), draft_id: z.string() }), (a) => `send draft ${a.draft_id} from account ${a.account}, to the recipients it holds`);

/** What makes reply and forward ask: the same flag the tool takes, true only when it sends. */
export const sends = (args: Readonly<Record<string, unknown>>): boolean => args["send"] === true;

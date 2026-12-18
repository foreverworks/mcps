import { summaryFrom } from "@foreverworks/mcp-kit";
import { z } from "zod";

import { recipients } from "../app/usecases/compose.js";

/**
 * The one line a person reads before a mail leaves (the policy's `summary`):
 * the account it goes out from, who receives it, what it carries and its
 * subject, computed with the same recipient reader the send uses.
 *
 * Nothing that decides who gets the mail is left out. Every address the caller
 * names is listed, Bcc included. The guard puts "<service>: " in front and cuts
 * the whole line at 300 characters, so the recipients get the room first and
 * the subject is clipped (marked with an ellipsis) to what is left. When the
 * addresses alone do not fit, the line begins with how many there are in each
 * field, lists as many as fit and says how many it did not show, and how many
 * of those were Bcc, so a cut can never silently drop a whole section.
 */

/** The 300 characters the guard allows, less the service name and ": " it puts in front. */
const LINE_CHARS = 290;
/** Room kept for the subject while recipients are placed: `, with subject "` and `"` and some of the subject itself. */
const SUBJECT_RESERVE = 40;
const SUBJECT_MIN = 20;

const clip = (text: string, max: number): string => {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
};

type Field = "to" | "cc" | "bcc";
/** A recipient field with its addresses, or a fixed phrase for recipients the server computes. */
type Section = { readonly field: Field; readonly emails: readonly string[] } | { readonly text: string };

const sectionText = (section: Section): string => ("text" in section ? section.text : `${section.field} ${section.emails.join(", ")}`);

/** The addressed fields of a call, in the order a reader looks for them; a field with no address is not a section. */
const fieldsOf = (a: { readonly to?: string[] | undefined; readonly cc?: string[] | undefined; readonly bcc?: string[] | undefined }): readonly Section[] =>
  (["to", "cc", "bcc"] as const).flatMap((field): Section[] => {
    const emails = recipients(a[field], field).map((address) => address.email);
    return emails.length === 0 ? [] : [{ field, emails }];
  });

/**
 * The sections as one text of at most `budget` characters where that can be:
 * in full, or counted by field with as many addresses as fit and the number
 * left out (and how many of those were Bcc).
 */
const recipientText = (sections: readonly Section[], budget: number): string => {
  const full = sections.map(sectionText).join("; ");
  if (full.length <= budget) return full;
  const fixed = sections.filter((s): s is { readonly text: string } => "text" in s).map((s) => s.text);
  const addressed = sections.filter((s): s is { readonly field: Field; readonly emails: readonly string[] } => "field" in s);
  const flat = addressed.flatMap((s) => s.emails.map((email) => ({ field: s.field, email })));
  const counts = `${addressed.map((s) => `${s.field} ${s.emails.length}`).join(", ")} addresses (too many to list in full): `;
  const lead = fixed.length === 0 ? "" : `${fixed.join("; ")}; `;
  const shownUpTo = (k: number): string => {
    const left = flat.slice(k);
    const bcc = left.filter((x) => x.field === "bcc").length;
    const more = left.length === 0 ? "" : `, and ${left.length} more not shown${bcc > 0 ? `, including ${bcc} bcc` : ""}`;
    return `${lead}${counts}${flat.slice(0, k).map((x) => x.email).join(", ")}${more}`;
  };
  let k = flat.length;
  while (k > 0 && shownUpTo(k).length > budget) k -= 1;
  return shownUpTo(k);
};

/** The line from its head, recipients, attachments and subject: recipients are placed first, the subject takes what remains. */
const compose = (head: string, sections: readonly Section[], attachments: string, subject: string | undefined, subjectWhenMissing: string | undefined): string => {
  const hasSubject = subject !== undefined && subject.trim() !== "";
  const budget = LINE_CHARS - head.length - 1 - attachments.length - (hasSubject ? SUBJECT_RESERVE : 0);
  const who = recipientText(sections, budget);
  const body = `${head} ${who === "" ? "to nobody listed" : who}${attachments}`;
  if (!hasSubject) return subjectWhenMissing === undefined ? body : `${body}, ${subjectWhenMissing}`;
  const room = Math.max(SUBJECT_MIN, LINE_CHARS - body.length - ', with subject ""'.length);
  return `${body}, with subject "${clip(subject, room)}"`;
};

const outbox = (account: string, from: string | undefined): string => `account ${account}${from === undefined || from === "" ? "" : ` (as ${from})`}`;

const attachmentsPhrase = (own: readonly unknown[] | undefined): string => (own === undefined || own.length === 0 ? "" : `, with ${own.length} attached file${own.length === 1 ? "" : "s"}`);

const composed = {
  account: z.string(),
  to: z.array(z.string()).optional(),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  subject: z.string().optional(),
  from: z.string().optional(),
  attachments: z.array(z.unknown()).optional(),
};

/** send_message: a new mail goes out now. */
export const sendMessageLine = summaryFrom(z.object(composed), (a) =>
  compose(`send an email from ${outbox(a.account, a.from)}`, fieldsOf(a), attachmentsPhrase(a.attachments), a.subject, "with no subject"),
);

/**
 * reply with send: true. Without `to` the reply goes to the original's reply
 * recipients (computed by the server, from the message itself); `to` replaces
 * only that. Reply all adds everyone else on the original whatever `to` says,
 * and `cc` and `bcc` add to all of it.
 */
export const replyLine = summaryFrom(z.object({ ...composed, message_id: z.string(), reply_all: z.boolean().optional() }), (a) => {
  const fields = fieldsOf(a);
  const given = fields.filter((s) => "field" in s && s.field === "to");
  const sections: Section[] = [
    ...(given.length > 0 ? given : [{ text: "to the original's reply recipients" }]),
    ...(a.reply_all === true ? [{ text: "also to everyone else on the original's To and Cc (reply all)" }] : []),
    ...fields.filter((s) => !("field" in s && s.field === "to")),
  ];
  return compose(`send a reply to message ${a.message_id} from ${outbox(a.account, a.from)}`, sections, attachmentsPhrase(a.attachments), a.subject, undefined);
});

/** forward with send: true; the original's attachments travel unless include_attachments is false. */
export const forwardLine = summaryFrom(z.object({ ...composed, message_id: z.string(), include_attachments: z.boolean().default(true) }), (a) =>
  compose(
    `send message ${a.message_id} forwarded from ${outbox(a.account, a.from)}`,
    fieldsOf(a),
    `${a.include_attachments ? ", carrying the original's attachments" : ", without the original's attachments"}${attachmentsPhrase(a.attachments)}`,
    a.subject,
    undefined,
  ),
);

/** send_draft: the draft's own recipients are not read here, so the line names the draft. */
export const sendDraftLine = summaryFrom(z.object({ account: z.string(), draft_id: z.string() }), (a) => `send draft ${a.draft_id} from account ${a.account}, to the recipients it holds`);

/** What makes reply and forward ask: the same flag the tool takes, true only when it sends. */
export const sends = (args: Readonly<Record<string, unknown>>): boolean => args["send"] === true;

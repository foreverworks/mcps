import { mergePolicies, toolsetPolicy, type ToolPolicy, type Toolsets } from "@foreverworks/mcp-kit";

import { forwardLine, replyLine, sendDraftLine, sendMessageLine, sends } from "../gmail/mcp/summaries.js";
import { COLLABORATION } from "../collaboration/policy.js";
import type { ConsentProduct } from "../consent/domain/consent.js";
import { CONSENT } from "../consent/policy.js";
import { CONTACTS } from "../contacts/policy.js";
import { DOCS } from "../docs/policy.js";
import { EDITORS } from "../editors/policy.js";
import { MEET } from "../meet/policy.js";
import { SHEETS } from "../sheets/policy.js";
import { SLIDES } from "../slides/policy.js";
import { TASKS } from "../tasks/policy.js";

/**
 * Every tool of the server, classified (packages/mcp-kit, policy.ts), one map
 * per product so each product's list sits beside its tools. Nothing here is
 * `money`; the outward writes (a sent mail, an invitation answered) are `write`,
 * and their descriptions say a send needs the user's explicit go. A mail that
 * leaves (send_message, send_draft, reply or forward with send) and a change to
 * who can open a file (share_file, update_permission) are marked `confirm`, so a
 * deployment that sets MCP_CONFIRM has the server itself ask a person; reply and
 * forward ask only with send true, and a draft they save stays free. A write marked
 * `idempotent` sets a state rather than adding one (labels on or off, a message
 * in or out of the trash); test/gmail/idempotent.test.ts holds each to that.
 */
const SERVER: ToolPolicy = {
  list_accounts: { access: "read" },
  health: { access: "read" },
};

const GMAIL: ToolPolicy = {
  search_threads: { access: "read" },
  get_thread: { access: "read" },
  get_message: { access: "read" },
  get_messages: { access: "read" },
  get_attachment: { access: "read" },
  harvest_attachments: { access: "read" },
  list_history: { access: "read" },
  list_labels: { access: "read" },
  get_draft: { access: "read" },
  list_drafts: { access: "read" },
  create_draft: { access: "write" },
  update_draft: { access: "write" },
  delete_draft: { access: "write" },
  send_draft: { access: "write", confirm: true, summary: sendDraftLine },
  send_message: { access: "write", confirm: true, summary: sendMessageLine },
  reply: { access: "write", confirm: true, summary: replyLine, confirmWhen: sends, confirmWhenText: "that sends" },
  forward: { access: "write", confirm: true, summary: forwardLine, confirmWhen: sends, confirmWhenText: "that sends" },
  create_label: { access: "write" },
  update_label: { access: "write" },
  delete_label: { access: "write" },
  modify_labels: { access: "write", idempotent: true },
  modify_labels_matching: { access: "write" },
  sender_breakdown: { access: "read" },
  list_filters: { access: "read" },
  create_filter: { access: "write" },
  delete_filter: { access: "write" },
  trash: { access: "write", idempotent: true },
  untrash: { access: "write", idempotent: true },
  mark_spam: { access: "write", idempotent: true },
  unmark_spam: { access: "write", idempotent: true },
};

const CALENDAR: ToolPolicy = {
  agenda: { access: "read" },
  list_calendars: { access: "read" },
  get_event: { access: "read" },
  free_busy: { access: "read" },
  find_time: { access: "read" },
  create_event: { access: "write" },
  update_event: { access: "write" },
  delete_event: { access: "write" },
  respond_to_invite: { access: "write" },
};

const DRIVE: ToolPolicy = {
  start_drive_cursor: { access: "read" },
  drive_changes: { access: "read" },
  resolve_path: { access: "read" },
  path_of: { access: "read" },
  list_folder: { access: "read" },
  find_files: { access: "read" },
  describe_file: { access: "read" },
  read_doc: { access: "read" },
  // The local replica (DRIVE_REPLICA_ROOT): reads of files on disk; drive_pack writes only into the downloads folder, like download_file.
  drive_tree: { access: "read" },
  drive_grep: { access: "read" },
  drive_read_many: { access: "read" },
  drive_pack: { access: "read" },
  drive_stat: { access: "read" },
  drive_replica_status: { access: "read" },
  copy_file: { access: "write" },
  move_file: { access: "write" },
  rename_file: { access: "write" },
  create_folder: { access: "write" },
  trash_file: { access: "write" },
  untrash_file: { access: "write" },
  upload_file: { access: "write" },
  // Writes only into its downloads folder; on Drive it reads.
  download_file: { access: "read" },
};

/**
 * The products whose tools carry the product's icon in tools/list
 * (icons/<product>-32.png, drawn by scripts/icons.ts). The account, consent,
 * full-API and collaboration tools span products and carry none.
 */
export const PRODUCTS: Readonly<Record<string, ToolPolicy>> = { gmail: GMAIL, calendar: CALENDAR, drive: DRIVE, docs: DOCS, sheets: SHEETS, slides: SLIDES, tasks: TASKS, contacts: CONTACTS, meet: MEET };

/**
 * What every toolset needs, so no toolset holds it: list_accounts names the
 * labels every other tool takes, health is where every remedy points, and
 * consent is how any product's missing or lapsed grant is made, including a
 * grant another product leans on (Meet reads an event through the Calendar
 * grant; Docs, Sheets and Slides may run on Drive's).
 */
export const ALWAYS: ToolPolicy = mergePolicies(SERVER, CONSENT);

/**
 * The toolsets GOOGLE_TOOLSETS chooses from (packages/mcp-kit toolsets.ts),
 * one per product folder of src/, in the order the README lists them. The
 * editors' API reference serves the batch tools of Docs, Sheets and Slides,
 * so it is in all three and loads with any of them; collaboration (comments,
 * sharing, revisions) acts on any Drive file and is its own.
 */
export const TOOLSETS = {
  gmail: GMAIL,
  calendar: CALENDAR,
  drive: DRIVE,
  docs: { ...DOCS, ...EDITORS },
  sheets: { ...SHEETS, ...EDITORS },
  slides: { ...SLIDES, ...EDITORS },
  collaboration: COLLABORATION,
  tasks: TASKS,
  contacts: CONTACTS,
  meet: MEET,
} as const satisfies Toolsets;

export type Toolset = keyof typeof TOOLSETS;

/**
 * The toolsets whose tools run on each product's grants: list_accounts and
 * health show a product's section when one of them is loaded, and `setup`
 * consents a product when one of them is chosen. Comments, sharing and
 * revisions act as a Docs, Sheets and Slides account, so they run on its grant.
 */
export const GRANT_TOOLSETS = {
  gmail: ["gmail"],
  calendar: ["calendar"],
  drive: ["drive"],
  editors: ["docs", "sheets", "slides", "collaboration"],
  tasks: ["tasks"],
  contacts: ["contacts"],
  meet: ["meet"],
} as const satisfies Readonly<Record<ConsentProduct, readonly Toolset[]>>;

/** Every toolset, which is what an unset GOOGLE_TOOLSETS loads. */
export const ALL_TOOLSETS: readonly Toolset[] = Object.keys(TOOLSETS) as Toolset[];

/** The policy of a server that loads these toolsets. */
export const policyFor = (loaded: readonly Toolset[]): ToolPolicy => toolsetPolicy(ALWAYS, TOOLSETS, loaded);

/** Every tool of the server: the policy with every toolset loaded, which also refuses a tool two products classify. */
export const POLICY: ToolPolicy = policyFor(ALL_TOOLSETS);

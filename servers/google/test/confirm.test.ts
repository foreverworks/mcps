/**
 * Which tools ask a person (packages/mcp-kit policy.ts, MCP_CONFIRM), and the
 * one line they ask with: a mail that leaves and a change to who can open a
 * file are confirmed writes, a reply or forward only when it sends.
 */
import { needsPerson, needsPersonFor, type ToolArgs, type ToolRule } from "@foreverworks/mcp-kit";
import { describe, expect, it } from "vitest";

import { POLICY } from "../src/mcp/policy.js";

const rule = (name: string): ToolRule => POLICY[name] as ToolRule;
const line = (name: string, args: ToolArgs): string => {
  const r = rule(name);
  if (!needsPerson(r)) throw new Error(`${name} is not confirmed`);
  return r.summary(args);
};

describe("the confirmed writes", () => {
  it.each(["send_message", "send_draft", "share_file", "update_permission"])("%s always asks, and stays a write", async (name) => {
    expect(rule(name).access).toBe("write");
    expect(needsPerson(rule(name))).toBe(true);
    expect(await needsPersonFor(rule(name), { send: false })).toBe(true);
  });

  it.each(["reply", "forward"])("%s asks only when it sends", async (name) => {
    expect(needsPerson(rule(name))).toBe(true);
    expect(await needsPersonFor(rule(name), { send: true })).toBe(true);
    expect(await needsPersonFor(rule(name), { send: false })).toBe(false);
    expect(await needsPersonFor(rule(name), {})).toBe(false);
  });

  it("leaves drafts and the other writes free", () => {
    for (const name of ["create_draft", "update_draft", "delete_draft", "remove_permission", "create_event", "respond_to_invite"]) {
      expect(needsPerson(rule(name)), name).toBe(false);
    }
  });

  it("every line is one line that fits the guard's 300 characters, whatever the recipients", () => {
    const many = Array.from({ length: 40 }, (_, i) => `p${i}@example.com`);
    const lines = [
      line("send_message", { account: "work", to: many, cc: many, bcc: many, subject: "x".repeat(500) }),
      line("reply", { account: "work", message_id: "m1", to: many, bcc: many, send: true }),
      line("forward", { account: "work", message_id: "m1", to: many, subject: "Fwd", send: true }),
    ];
    for (const l of lines) {
      expect(l).not.toMatch(/\n/);
      expect(`google: ${l}`.length).toBeLessThanOrEqual(300);
    }
  });
});

describe("the lines a person reads", () => {
  it("names the account, every recipient and the subject of a new mail", () => {
    expect(line("send_message", { account: "work", to: ["Ana <ana@example.com>"], cc: ["b@example.org, c@example.org"], bcc: ["d@example.net"], subject: "Offer", from: "me@example.com" })).toBe(
      'send an email from account work (as me@example.com) to ana@example.com; cc b@example.org, c@example.org; bcc d@example.net, with subject "Offer"',
    );
  });

  it("says when a mail has no subject, and refuses a recipient that is not an address", () => {
    expect(line("send_message", { account: "work", to: ["ana@example.com"] })).toBe("send an email from account work to ana@example.com, with no subject");
    expect(line("send_message", { account: "work", to: ["not an address"] })).toContain("will be refused");
  });

  it("counts the files a mail carries, and for a forward says whether the original's travel", () => {
    expect(line("send_message", { account: "work", to: ["a@example.com"], subject: "S", attachments: [{ path: "a.pdf" }, { path: "b.pdf" }] })).toBe(
      'send an email from account work to a@example.com, with 2 attached files, with subject "S"',
    );
    expect(line("reply", { account: "work", message_id: "m1", to: ["a@example.com"], attachments: [{ path: "a.pdf" }] })).toBe(
      "send a reply to message m1 from account work to a@example.com, with 1 attached file",
    );
    expect(line("forward", { account: "work", message_id: "m1", to: ["x@example.com"], include_attachments: true })).toBe(
      "send message m1 forwarded from account work to x@example.com, carrying the original's attachments",
    );
    expect(line("forward", { account: "work", message_id: "m1", to: ["x@example.com"], include_attachments: false, attachments: [{ path: "n.txt" }] })).toBe(
      "send message m1 forwarded from account work to x@example.com, without the original's attachments, with 1 attached file",
    );
  });

  it("names the draft and its account", () => {
    expect(line("send_draft", { account: "home", draft_id: "r123" })).toBe("send draft r123 from account home, to the recipients it holds");
  });

  it("says who a reply really goes to: the computed recipients, everyone on the original with reply all, and the caller's additions", () => {
    expect(line("reply", { account: "work", message_id: "m1", send: true })).toBe("send a reply to message m1 from account work to the original's reply recipients");
    expect(line("reply", { account: "work", message_id: "m1", reply_all: true, cc: ["c@example.com"], send: true })).toBe(
      "send a reply to message m1 from account work to the original's reply recipients; also to everyone else on the original's To and Cc (reply all); cc c@example.com",
    );
    expect(line("reply", { account: "work", message_id: "m1", reply_all: true, to: ["x@example.com"], bcc: ["y@example.com"], subject: "Re: Offer", send: true })).toBe(
      'send a reply to message m1 from account work to x@example.com; also to everyone else on the original\'s To and Cc (reply all); bcc y@example.com, with subject "Re: Offer"',
    );
    expect(line("reply", { account: "work", message_id: "m1", to: ["x@example.com"], send: true })).toBe("send a reply to message m1 from account work to x@example.com");
  });

  it("lists every address, then clips the subject to what is left, marked", () => {
    const addresses = Array.from({ length: 8 }, (_, i) => `person${i}@example.com`);
    const l = line("send_message", { account: "work", to: addresses, subject: "A very long subject ".repeat(10) });
    for (const address of addresses) expect(l).toContain(address);
    expect(l).toMatch(/with subject ".*…"$/);
    expect(`google: ${l}`.length).toBeLessThanOrEqual(300);
  });

  it("when the addresses cannot all fit, counts them by field, lists what fits and says how many bcc it left out", () => {
    const long = (tag: string, i: number) => `${tag}${i}-${"x".repeat(90)}@example.com`;
    const l = line("send_message", {
      account: "work",
      to: [long("to", 1), long("to", 2), long("to", 3)],
      bcc: [long("bcc", 1)],
      subject: "Offer",
    });
    expect(l).toContain("to 3, bcc 1 addresses (too many to list in full): ");
    expect(l).toContain(long("to", 1));
    expect(l).toMatch(/, and \d+ more not shown, including 1 bcc/);
    expect(l).toContain('with subject "Offer"');
    expect(`google: ${l}`.length).toBeLessThanOrEqual(300);
  });

  it("names the file, the grantee and the role of a share", () => {
    expect(line("share_file", { account: "work", file_id: "https://docs.example.com/d/abc_123/edit", type: "user", role: "writer", email_address: "ana@example.com", notify: true })).toBe(
      "share file abc_123 from account work with user ana@example.com as writer, with Drive's email",
    );
    expect(line("share_file", { account: "work", file_id: "abc", type: "anyone", role: "reader" })).toBe("share file abc from account work with anyone with the link as reader");
    expect(line("share_file", { account: "work", file_id: "abc", type: "domain", domain: "example.com", role: "reader", expiration_time: "2030-01-01T00:00:00Z" })).toBe(
      "share file abc from account work with everyone at example.com as reader until 2030-01-01T00:00:00Z",
    );
  });

  it("names what a permission change does", () => {
    expect(line("update_permission", { account: "work", file_id: "abc", permission_id: "p9", role: "owner", transfer_ownership: true })).toBe(
      "change permission p9 on file abc from account work: role owner, ownership transfer",
    );
  });
});

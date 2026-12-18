/**
 * The server as a client sees it, through the kit's guard, against an
 * in-memory vault: no CLI, no network, no real credential.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkPolicy, idempotentWrites, sha256Of } from "@foreverworks/mcp-kit";
import { describe, expect, it, vi } from "vitest";

import type { VaultPort } from "../src/app/ports.js";
import { buildDeps } from "../src/composition.js";
import { asAppError, fail, outcomeUnknown, unavailable } from "../src/domain/errors.js";
import { makePwnedRange } from "../src/infra/pwned.js";
import { POLICY } from "../src/mcp/policy.js";
import { registerAll } from "../src/mcp/register.js";
import { connected, INBOX, login, note, RANGE, SECRET_SHA1 } from "./support.js";

const ID = login().id;
const NOTE = note().id;

describe("the bitwarden tools", () => {
  it("finds logins without handing out a secret", async () => {
    const { call } = await connected();
    const found = await call("find_logins", { search: "forum" });
    expect(found.count).toBe(1);
    expect(found.logins[0]).toMatchObject({ id: ID, username: "bot@example.com", hasPassword: true, hasTotp: true, collections: ["Agents"] });
    const text = JSON.stringify(found) + JSON.stringify(await call("get_login", { id: ID }));
    expect(text).not.toContain("s3cret");
    expect(text).not.toContain("GEZDGNBV");
    expect(text).not.toContain("1234");
    expect(text).toContain("recovery: abc");
  });

  it("syncs before every read, and sync itself pulls the vault whatever the gate", async () => {
    const { call, syncs } = await connected();
    await call("find_logins", { search: "forum" });
    await call("get_login", { id: ID });
    await call("get_password", { id: ID });
    await call("totp", { id: ID });
    expect(syncs).toEqual([undefined, undefined, undefined, undefined]);
    expect(await call("sync")).toMatchObject({ lastSync: "2026-01-01T00:00:00.000Z" });
    expect(syncs.at(-1)).toBe(true);
  });

  it("hands the password out through get_password only", async () => {
    const { call } = await connected();
    expect(await call("get_password", { id: ID })).toMatchObject({ password: "s3cret-Pa55!", username: "bot@example.com" });
  });

  it("finds a secure note and names its fields, without the hidden value", async () => {
    const { call } = await connected();
    const found = await call("find_logins", { search: "licence" });
    expect(found.logins).toEqual([expect.objectContaining({ id: NOTE, kind: "note", hasPassword: false, hasTotp: false })]);
    const detail = await call("get_login", { id: NOTE });
    expect(detail).toMatchObject({ kind: "note", notes: "See license field", fields: [{ name: "License", hidden: true }] });
    expect(JSON.stringify(found) + JSON.stringify(detail)).not.toContain("AAAAA");
  });

  it("hands a custom field out through get_field, hidden or not, by name in any case", async () => {
    const { call, syncs } = await connected();
    expect(await call("get_field", { id: NOTE, field: "license" })).toEqual({
      id: NOTE,
      kind: "note",
      name: "Editor licence",
      field: "License",
      hidden: true,
      value: "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE",
    });
    expect(await call("get_field", { id: ID, field: "plan" })).toMatchObject({ kind: "login", hidden: false, value: "free" });
    expect(syncs).toEqual([undefined, undefined]);
    expect((await call("get_field", { id: NOTE, field: "key" })).error).toMatchObject({ kind: "input", message: expect.stringContaining("its fields: License") });
  });

  it("refuses a password, a code or a login-only edit for a secure note, naming the argument, and leaves it as it was", async () => {
    const { call, items } = await connected();
    for (const [tool, args, named] of [
      ["get_password", {}, "a password"],
      ["totp", {}, "an authenticator key"],
      ["update_login", { name: "renamed", password: "x" }, "password"],
      ["update_login", { rotate_password: true }, "rotate_password"],
      ["update_login", { url: "https://example.com", username: "u", totp_secret: "JBSWY3DPEHPK3PXP", replace_totp: true }, "url, username, totp_secret, replace_totp"],
    ] as const) {
      expect((await call(tool, { id: NOTE, ...args })).error).toMatchObject({
        kind: "input",
        message: expect.stringContaining(`is a secure note, which has no ${named}`),
      });
    }
    expect(items.get(NOTE)).toEqual(note());
  });

  it("renames a secure note, keeping its notes and its hidden field", async () => {
    const { call, items } = await connected();
    const renamed = await call("update_login", { id: NOTE, name: "TO DELETE: Editor licence" });
    expect(renamed).toMatchObject({ id: NOTE, kind: "note", name: "TO DELETE: Editor licence", hasPassword: false, hasTotp: false, collections: ["Agents"] });
    expect(JSON.stringify(renamed)).not.toContain("AAAAA");
    expect(items.get(NOTE)).toEqual({ ...note(), name: "TO DELETE: Editor licence", revisionDate: "renamed" });
    expect((await call("find_logins", { search: "to delete" })).logins).toEqual([expect.objectContaining({ id: NOTE, name: "TO DELETE: Editor licence" })]);
  });

  it("adds to a secure note's notes on a new line, or replaces them, as asked, and refuses both at once", async () => {
    const { call, items } = await connected();
    await call("update_login", { id: NOTE, append_notes: "the licence was cancelled" });
    expect(items.get(NOTE)).toMatchObject({ name: "Editor licence", notes: "See license field\nthe licence was cancelled", fields: note().fields });
    await call("update_login", { id: NOTE, name: "Old licence", notes: "replaced" });
    expect(items.get(NOTE)).toMatchObject({ name: "Old licence", notes: "replaced", fields: note().fields });
    expect((await call("update_login", { id: NOTE, notes: "x", append_notes: "y" })).error.kind).toBe("input");
    expect(items.get(NOTE)?.notes).toBe("replaced");
  });

  it("computes the TOTP code from the stored key", async () => {
    const { call } = await connected();
    expect(await call("totp", { id: ID })).toMatchObject({ code: "287082", secondsLeft: 1 });
  });

  it("creates a login with a generated password, in the default collection, and returns no password", async () => {
    const { call, items } = await connected();
    const created = await call("create_login", { name: "Example", url: "https://example.com", username: "a@b.c", length: 20 });
    expect(created).toMatchObject({ name: "Example", passwordGenerated: true, collections: ["Agents"], urls: ["https://example.com"] });
    expect(JSON.stringify(created)).not.toMatch(/"password"/);
    const stored = items.get(created.id)!;
    expect(stored.password).toHaveLength(20);
    expect(stored).toMatchObject({ organizationId: "org-1", collectionIds: ["c-agents"] });
  });

  it("changes only what is named, rotates on request, and keeps the old password readable", async () => {
    const { call, items } = await connected();
    const updated = await call("update_login", { id: ID, rotate_password: true });
    expect(updated).toMatchObject({ passwordChanged: true, previousPassword: expect.stringContaining("previous: true") });
    const stored = items.get(ID)!;
    expect(stored.password).toHaveLength(24);
    expect(stored).toMatchObject({ username: "bot@example.com", notes: "recovery: abc", totp: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" });
    expect(await call("get_password", { id: ID, previous: true })).toMatchObject({ password: "s3cret-Pa55!", previous: true });
    expect(await call("get_password", { id: ID })).toMatchObject({ password: stored.password });
  });

  it("appends to the notes instead of replacing them, when asked", async () => {
    const { call, items } = await connected();
    await call("update_login", { id: ID, append_notes: "backup code: 1111-2222" });
    expect(items.get(ID)?.notes).toBe("recovery: abc\nbackup code: 1111-2222");
    expect((await call("update_login", { id: ID, notes: "x", append_notes: "y" })).error.kind).toBe("input");
  });

  it("replaces a different authenticator key only when told to, keeps the old one, and returns a code from the stored key", async () => {
    const { call, items } = await connected();
    const refused = await call("update_login", { id: ID, totp_secret: "JBSWY3DPEHPK3PXP" });
    expect(refused.error).toMatchObject({ kind: "input", message: expect.stringContaining("replace_totp") });
    expect(items.get(ID)?.totp).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");

    // The same key, spaced and lower case, is not a replacement.
    expect((await call("update_login", { id: ID, totp_secret: "gezd gnbv gy3t qojq gezd gnbv gy3t qojq" })).totp).toEqual({ code: "287082", secondsLeft: 1 });

    const replaced = await call("update_login", { id: ID, totp_secret: "JBSWY3DPEHPK3PXP", replace_totp: true });
    expect(replaced.totp).toEqual({ code: "996554", secondsLeft: 1 });
    expect(JSON.stringify(replaced)).not.toContain("JBSWY3DP");
    const stored = items.get(ID)!;
    expect(stored.totp).toBe("JBSWY3DPEHPK3PXP");
    expect(stored.fields).toContainEqual({ name: "totp replaced 1970-01-01", value: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", hidden: true });
  });

  it("returns the first code when a login is created with a key", async () => {
    const { call } = await connected();
    expect((await call("create_login", { name: "With 2FA", totp_secret: "JBSWY3DPEHPK3PXP" })).totp).toEqual({ code: "996554", secondsLeft: 1 });
  });

  it("stores a password given in a file exactly, line ending dropped, and says how long it was", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bitwarden-inbox-"));
    await writeFile(join(dir, "key.txt"), "pk_live_0123456789abcdefghijklmnopqrstuvwxyz\n");
    const { call, items } = await connected(dir);
    const created = await call("create_login", { name: "API", password_file: { path: "key.txt" } });
    expect(created).toMatchObject({ passwordGenerated: false, passwordLength: 44 });
    expect(JSON.stringify(created)).not.toContain("pk_live");
    expect(items.get(created.id)?.password).toBe("pk_live_0123456789abcdefghijklmnopqrstuvwxyz");

    const text = "n3w-Secret!";
    const updated = await call("update_login", { id: ID, password_file: { content_base64: Buffer.from(text).toString("base64"), sha256: sha256Of(Buffer.from(text)) } });
    expect(updated).toMatchObject({ passwordChanged: true, passwordLength: 11 });
    expect(items.get(ID)?.password).toBe(text);
  });

  it("refuses a password file that is not one line, or bytes that are not the ones hashed, and changes nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bitwarden-inbox-"));
    await writeFile(join(dir, "two.txt"), "one\ntwo\n");
    const { call, items } = await connected(dir);
    expect((await call("update_login", { id: ID, password_file: { path: "two.txt" } })).error).toMatchObject({ kind: "input", message: expect.stringContaining("more than one line") });
    const typed = await call("update_login", { id: ID, password_file: { content_base64: Buffer.from("abd").toString("base64"), sha256: sha256Of(Buffer.from("abc")) } });
    expect(typed.error).toMatchObject({ kind: "checksum_mismatch" });
    expect((await call("update_login", { id: ID, password: "x", password_file: { path: "two.txt" } })).error.kind).toBe("input");
    expect(items.get(ID)?.password).toBe("s3cret-Pa55!");
  });

  it("refuses a key it could not turn into codes, and an unknown collection", async () => {
    const { call } = await connected();
    expect((await call("update_login", { id: ID, totp_secret: "steam://XYZ" })).error.kind).toBe("input");
    // One character short, one too many, a letter base32 does not use: each a sign of a mistyped key.
    for (const key of ["JBSWY3DPEHPK3PX", "JBSWY3DPEHPK3PXPA", "JBSWY3DPEHPK3PX1", "JBSWY3DP-EHPK3PXP"]) {
      expect((await call("create_login", { name: "x", totp_secret: key })).error).toMatchObject({ kind: "input", message: expect.stringContaining("totp_secret is refused") });
    }
    expect((await call("create_login", { name: "x", collection: "Nope" })).error.kind).toBe("input");
    expect((await call("update_login", { id: ID, password: "a", rotate_password: true })).error.kind).toBe("input");
  });
});

/** An invented service account key, as Google writes one: pretty-printed JSON with a PEM key inside, a final line ending, 2,3xx bytes. */
const SERVICE_ACCOUNT_KEY = `${JSON.stringify(
  {
    type: "service_account",
    project_id: "example-project",
    private_key_id: "0123456789abcdef0123456789abcdef01234567",
    private_key: `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(52)}\n-----END PRIVATE KEY-----\n`,
    client_email: "reviews@example-project.iam.gserviceaccount.com", // personal-data-check: allow (an invented service account)
    client_id: "100000000000000000001",
    token_uri: "https://oauth2.googleapis.com/token",
  },
  null,
  2,
)}\n`;

const inboxWith = async (files: Record<string, string | Uint8Array>) => {
  const dir = await mkdtemp(join(tmpdir(), "bitwarden-inbox-"));
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
};

describe("create_note", () => {
  it("stores a key file whole in a hidden field, past the password limit, and returns its checksum, never its text", async () => {
    expect(SERVICE_ACCOUNT_KEY.length).toBeGreaterThan(2000);
    const dir = await inboxWith({ "sa.json": SERVICE_ACCOUNT_KEY });
    const { call, items } = await connected(dir);
    const created = await call("create_note", {
      name: "Play service account key (example-app)",
      notes: "Replies to Play reviews for example-app.",
      fields: [{ name: "key.json", file: { path: "sa.json" } }, { name: "client email", value: "reviews@example-project.iam.gserviceaccount.com", hidden: false }], // personal-data-check: allow (an invented service account)
    });
    expect(created).toMatchObject({
      kind: "note",
      name: "Play service account key (example-app)",
      collections: ["Agents"],
      notesLength: 40,
      fields: [
        { name: "key.json", hidden: true, length: SERVICE_ACCOUNT_KEY.length, fromFile: { sha256: sha256Of(Buffer.from(SERVICE_ACCOUNT_KEY)), size: Buffer.byteLength(SERVICE_ACCOUNT_KEY) } },
        { name: "client email", hidden: false, length: 47 },
      ],
    });
    const text = JSON.stringify(created);
    expect(text).not.toContain("PRIVATE KEY");
    expect(text).not.toContain("reviews@");
    expect(items.get(created.id)).toMatchObject({ kind: "note", organizationId: "org-1", collectionIds: ["c-agents"], notes: "Replies to Play reviews for example-app." });

    const detail = await call("get_login", { id: created.id });
    expect(detail.fields).toEqual([{ name: "key.json", hidden: true }, { name: "client email", value: "reviews@example-project.iam.gserviceaccount.com" }]); // personal-data-check: allow (an invented service account)
    expect(JSON.stringify(detail)).not.toContain("PRIVATE KEY");
    const out = await call("get_field", { id: created.id, field: "KEY.JSON" });
    expect(out).toMatchObject({ kind: "note", field: "key.json", hidden: true, value: SERVICE_ACCOUNT_KEY });
    expect(sha256Of(Buffer.from(out.value))).toBe(created.fields[0].fromFile.sha256);
  });

  it("keeps a byte-order mark and every line ending, so the stored text is the file's bytes exactly", async () => {
    const bytes = Buffer.from("\uFEFFline one\r\nline two\n\n");
    const dir = await inboxWith({ "token.txt": bytes });
    const { call, items } = await connected(dir);
    const created = await call("create_note", { name: "Token", fields: [{ name: "token", file: { path: "token.txt" } }] });
    expect(created.fields[0].fromFile).toEqual({ sha256: sha256Of(bytes), size: bytes.length });
    expect(Buffer.from(items.get(created.id)!.fields[0]!.value!)).toEqual(bytes);
  });

  it("takes a file a script sent as base64 with its checksum, and refuses bytes that are not the ones hashed", async () => {
    const { call } = await connected();
    const body = Buffer.from(SERVICE_ACCOUNT_KEY);
    const ok = await call("create_note", { name: "Key", fields: [{ name: "key", file: { content_base64: body.toString("base64"), sha256: sha256Of(body) } }] });
    expect(ok.fields[0].fromFile.sha256).toBe(sha256Of(body));
    const bad = await call("create_note", { name: "Key", fields: [{ name: "key", file: { content_base64: Buffer.from("abd").toString("base64"), sha256: sha256Of(Buffer.from("abc")) } }] });
    expect(bad.error).toMatchObject({ kind: "checksum_mismatch" });
  });

  it("refuses, before anything is stored, what Bitwarden would not keep or get_field could not find", async () => {
    const dir = await inboxWith({ "big.txt": "x".repeat(3696), "max.txt": "x".repeat(3695), "binary.bin": Uint8Array.from([0xff, 0xfe, 0x00, 0x80]), "empty.txt": "" });
    const { call, items, client } = await connected(dir);
    const before = items.size;
    const refused = async (args: Record<string, unknown>) => (await call("create_note", { name: "x", ...args })).error;
    expect(await refused({ fields: [{ name: "big", file: { path: "big.txt" } }] })).toMatchObject({ kind: "input", message: expect.stringContaining("at most 3695") });
    expect(await refused({ fields: [{ name: "bin", file: { path: "binary.bin" } }] })).toMatchObject({ kind: "input", message: expect.stringContaining("not UTF-8") });
    expect(await refused({ fields: [{ name: "e", file: { path: "empty.txt" } }] })).toMatchObject({ kind: "input", message: expect.stringContaining("empty") });
    expect(await refused({ fields: [{ name: "a", value: "1" }, { name: " A ", value: "2" }] })).toMatchObject({ kind: "input", message: expect.stringContaining("must differ") });
    expect(await refused({ fields: [{ name: "a", value: "1", file: { path: "max.txt" } }] })).toMatchObject({ kind: "input", message: expect.stringContaining("exactly one") });
    expect(await refused({ fields: [{ name: "a" }] })).toMatchObject({ kind: "input" });
    expect(await client.callTool({ name: "create_note", arguments: { name: "x", fields: [] } })).toMatchObject({ isError: true });
    expect(await refused({ fields: [{ name: "a", value: "1" }], notes: "é".repeat(3720) })).toMatchObject({ kind: "input", message: expect.stringContaining("at most 7439") });
    expect(await refused({ fields: [{ name: "a", value: "1" }], collection: "Nope" })).toMatchObject({ kind: "input" });
    expect(items.size).toBe(before);
    expect((await call("create_note", { name: "x", fields: [{ name: "max", file: { path: "max.txt" } }] })).fields[0].length).toBe(3695);
  });

  it("fails, naming the note, when the vault reads back something other than what was sent", async () => {
    const truncating = (v: VaultPort): VaultPort => ({
      ...v,
      createNote: async (draft) => v.createNote({ ...draft, fields: draft.fields.map((f) => ({ ...f, value: f.value?.slice(0, 10) ?? null })) }),
    });
    const { call } = await connected(INBOX, truncating);
    const result = await call("create_note", { name: "x", fields: [{ name: "token", value: "0123456789abcdef" }] });
    expect(result.error).toMatchObject({ kind: "cli", message: expect.stringMatching(/note 0000.* was created, but .*field token/) });
  });
});

describe("replace_note_field", () => {
  const OLD = "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE";
  /** The note with a second, plain field and a history of its own, so what must stay is there to be lost. */
  const rich = () => ({ ...note(), fields: [...note().fields, { name: "plan", value: "team", hidden: false }], previousPasswords: [{ password: "License: older", until: "2026-01-01T00:00:00.000Z" }] });

  it("puts a typed value in the field named, in any case, and changes nothing else; the old value stays readable", async () => {
    const { call, items, syncs } = await connected();
    items.set(NOTE, rich());
    const replaced = await call("replace_note_field", { id: NOTE, field: "license", value: "new-värde" });
    expect(replaced).toEqual({
      id: NOTE, name: "Editor licence", collections: ["Agents"], field: "License", hidden: true,
      length: 9, sha256: sha256Of(Buffer.from("new-värde")), valueChanged: true, previousKept: true, revisionDate: "replaced",
    });
    expect(syncs).toEqual([true, true]);
    const { fields, previousPasswords, revisionDate, ...rest } = items.get(NOTE)!;
    expect(fields).toEqual([{ name: "License", value: "new-värde", hidden: true }, { name: "plan", value: "team", hidden: false }]);
    expect(previousPasswords).toHaveLength(2);
    expect(revisionDate).toBe("replaced");
    expect(rich()).toMatchObject(rest);

    expect(await call("get_field", { id: NOTE, field: "license" })).toMatchObject({ value: "new-värde" });
    expect(await call("get_field", { id: NOTE, field: "license", previous: true })).toMatchObject({ field: "License", value: OLD, previous: true, replacedAt: "2026-10-07T00:00:00.000Z" });
  });

  it("takes a file whole, by path or as base64 with its checksum, and answers the file's own SHA-256", async () => {
    const bytes = Buffer.from(SERVICE_ACCOUNT_KEY);
    const { call, items } = await connected(await inboxWith({ "new.json": bytes }));
    const byPath = await call("replace_note_field", { id: NOTE, field: "License", file: { path: "new.json" } });
    expect(byPath).toMatchObject({ length: SERVICE_ACCOUNT_KEY.length, sha256: sha256Of(bytes), valueChanged: true });
    expect(JSON.stringify(byPath)).not.toContain("PRIVATE KEY");
    expect(items.get(NOTE)?.fields[0]?.value).toBe(SERVICE_ACCOUNT_KEY);
    const token = Buffer.from("token\n");
    expect(await call("replace_note_field", { id: NOTE, field: "License", file: { content_base64: token.toString("base64"), sha256: sha256Of(token) } })).toMatchObject({ length: 6, sha256: sha256Of(token) });
    expect((await call("replace_note_field", { id: NOTE, field: "License", file: { content_base64: token.toString("base64"), sha256: sha256Of(bytes) } })).error.kind).toBe("checksum_mismatch");
    expect(items.get(NOTE)?.fields[0]?.value).toBe("token\n");
  });

  it("stores the value the field already holds again, says so, and takes no place in the history", async () => {
    const { call, items } = await connected();
    const same = await call("replace_note_field", { id: NOTE, field: "License", value: OLD });
    expect(same).toMatchObject({ sha256: sha256Of(Buffer.from(OLD)), valueChanged: false, revisionDate: "replaced" });
    expect(same).not.toHaveProperty("previousKept");
    expect(items.get(NOTE)?.previousPasswords).toEqual([]);
  });

  it("says that a plain text field's old value is not kept", async () => {
    const { call, items } = await connected();
    items.set(NOTE, rich());
    expect(await call("replace_note_field", { id: NOTE, field: "plan", value: "solo" })).toMatchObject({ hidden: false, valueChanged: true, previousKept: false });
    expect((await call("get_field", { id: NOTE, field: "plan", previous: true })).error).toMatchObject({ kind: "input", message: expect.stringContaining("no previous value") });
  });

  it("refuses a login, a wrong id, a field that is not there and a value it cannot take, and changes nothing", async () => {
    const { call, items } = await connected(await inboxWith({ "big.txt": "x".repeat(3696) }));
    const refused = async (args: Record<string, unknown>) => (await call("replace_note_field", { id: NOTE, field: "License", ...args })).error;
    expect(await refused({ id: ID, field: "pin", value: "1" })).toMatchObject({ kind: "input", message: expect.stringContaining("update_login") });
    expect(await refused({ id: "33333333-3333-4333-8333-333333333333", value: "1" })).toMatchObject({ kind: "not_found", remedy: expect.stringContaining("find_logins") });
    expect(await refused({ field: "key", value: "1" })).toMatchObject({ kind: "input", message: expect.stringContaining("its fields: License") });
    expect(await refused({})).toMatchObject({ kind: "input", message: expect.stringContaining("exactly one") });
    expect(await refused({ value: "1", file: { path: "big.txt" } })).toMatchObject({ kind: "input", message: expect.stringContaining("exactly one") });
    expect(await refused({ file: { path: "big.txt" } })).toMatchObject({ kind: "input", message: expect.stringContaining("at most 3695") });
    expect(items.get(NOTE)).toEqual(note());
    // The history keeps "License: <old>", which must fit as well, or Bitwarden refuses the edit.
    const long = { ...note(), fields: [{ name: "License", value: "x".repeat(3690), hidden: true }] };
    items.set(NOTE, long);
    expect(await refused({ value: "1" })).toMatchObject({ kind: "input", message: expect.stringContaining("create_note") });
    expect(items.get(NOTE)).toEqual(long);
  });

  it("says to read the note before trying again when the edit's outcome is not known", async () => {
    const failing = (change: Partial<VaultPort>) => connected(INBOX, (v) => ({ ...v, ...change }));
    const unknown = { kind: "outcome_unknown", remedy: expect.stringContaining("read the note before trying again") };
    const timedOut = await failing({ replaceNoteField: async () => fail(outcomeUnknown("timed out after 90s")) });
    expect((await timedOut.call("replace_note_field", { id: NOTE, field: "License", value: "secret-new" })).error).toMatchObject(unknown);

    // The edit went out and the sync after it failed.
    let synced = 0;
    const offline = await failing({ sync: async () => (++synced > 1 ? fail(unavailable("no network")) : undefined) });
    const unread = (await offline.call("replace_note_field", { id: NOTE, field: "License", value: "secret-new" })).error;
    expect(unread).toMatchObject({ ...unknown, message: expect.stringContaining("reading the note back failed: no network") });

    // Bitwarden answered yes and holds something else.
    const ignored = await failing({ replaceNoteField: async () => undefined });
    const differs = (await ignored.call("replace_note_field", { id: NOTE, field: "License", value: "secret-new" })).error;
    expect(differs).toMatchObject({ ...unknown, message: expect.stringContaining("field License") });
    // It stored the value and lost the rest of the note's text.
    const lossy = await connected(INBOX, (v) => ({
      ...v,
      replaceNoteField: async (id, field, value) => {
        await v.replaceNoteField(id, field, value);
        await v.editNote(id, { name: "Editor licence", notes: null });
      },
    }));
    expect((await lossy.call("replace_note_field", { id: NOTE, field: "License", value: "secret-new" })).error).toMatchObject({ ...unknown, message: expect.stringMatching(/in its notes$/) });
    expect(JSON.stringify([unread, differs])).not.toMatch(/secret-new|AAAAA/);
  });
});

describe("move_item", () => {
  const PERSONAL = "22222222-2222-4222-8222-222222222222";

  it("puts a login or a note in exactly the collection named, by name in any case or by id, and reads it back after a sync", async () => {
    const { call, items, moves, syncs } = await connected();
    const moved = await call("move_item", { id: ID, collection: "shared" });
    expect(moved).toEqual({ id: ID, kind: "login", name: "Forum login", collections: ["Shared"], previousCollections: ["Agents"], moved: true });
    expect(items.get(ID)).toEqual({ ...login(), collectionIds: ["c-shared"], revisionDate: "moved" });
    expect(moves).toEqual([{ id: ID, collectionIds: ["c-shared"] }]);
    expect(syncs).toEqual([undefined, true]);
    expect(JSON.stringify(moved)).not.toMatch(/s3cret|GEZDGNBV|1234/);

    expect(await call("move_item", { id: NOTE, collection: "c-shared" })).toMatchObject({ kind: "note", collections: ["Shared"], moved: true });

    // An item in two collections leaves the other one.
    items.set(ID, login({ collectionIds: ["c-agents", "c-shared"] }));
    expect(await call("move_item", { id: ID, collection: "Agents" })).toMatchObject({ collections: ["Agents"], previousCollections: ["Agents", "Shared"], moved: true });
    expect(items.get(ID)?.collectionIds).toEqual(["c-agents"]);
  });

  it("answers that an item is already there, and sends nothing, however often it is asked", async () => {
    const { call, items, moves, syncs } = await connected();
    expect(idempotentWrites(POLICY)).toEqual(["delete_item", "move_item"]);
    for (const collection of ["AGENTS", "c-agents"]) {
      expect(await call("move_item", { id: ID, collection })).toEqual({ id: ID, kind: "login", name: "Forum login", collections: ["Agents"], previousCollections: ["Agents"], moved: false });
    }
    expect(moves).toEqual([]);
    expect(syncs).toEqual([undefined, undefined]);
    expect(items.get(ID)).toEqual(login());

    expect((await call("move_item", { id: ID, collection: "Shared" })).moved).toBe(true);
    expect((await call("move_item", { id: ID, collection: "Shared" })).moved).toBe(false);
    expect(moves).toHaveLength(1);
  });

  it("refuses a collection of another organization, naming the item's own collections, and sends nothing", async () => {
    const { call, items, moves } = await connected();
    const refused = (await call("move_item", { id: ID, collection: "Team" })).error;
    expect(refused).toMatchObject({ kind: "input", message: expect.stringContaining("Example Org, and Team to Other Org") });
    expect(refused.message).toContain("(Agents, Shared)");
    expect(refused.message).toContain("web vault");
    expect(moves).toEqual([]);
    expect(items.get(ID)).toEqual(login());
  });

  it("refuses an item in the account's own vault, saying where to move it instead", async () => {
    const { call, items, moves } = await connected();
    items.set(PERSONAL, login({ id: PERSONAL, name: "Personal login", organizationId: null, collectionIds: [] }));
    const refused = (await call("move_item", { id: PERSONAL, collection: "Shared" })).error;
    expect(refused).toMatchObject({ kind: "input", message: expect.stringContaining("Personal login is in the account's own vault") });
    expect(refused.message).toContain("move it into Example Org in the web vault, choosing Shared there");
    expect(moves).toEqual([]);
  });

  it("refuses a collection the account does not have exactly as create_note does, and an unknown item as not_found", async () => {
    const { call, moves } = await connected();
    const viaMove = (await call("move_item", { id: ID, collection: "Nope" })).error;
    const viaNote = (await call("create_note", { name: "x", fields: [{ name: "a", value: "1" }], collection: "Nope" })).error;
    expect(viaMove).toEqual(viaNote);
    expect(viaMove).toMatchObject({ kind: "input", message: "no collection named Nope; health lists the collections" });
    expect((await call("move_item", { id: "99999999-9999-4999-8999-999999999999", collection: "Shared" })).error).toMatchObject({ kind: "not_found" });
    expect(moves).toEqual([]);
  });

  it("fails, naming the item, when the vault reads back other collections than it was sent", async () => {
    const ignoring = (v: VaultPort): VaultPort => ({ ...v, moveItem: async () => undefined });
    const { call } = await connected(INBOX, ignoring);
    const result = await call("move_item", { id: ID, collection: "Shared" });
    expect(result.error).toMatchObject({ kind: "cli", message: "Forum login was sent to Shared, but after a sync Bitwarden lists it in Agents; check it in the web vault" });
  });
});

describe("delete_item", () => {
  const PERSONAL = "22222222-2222-4222-8222-222222222222";
  const HIDDEN = "33333333-3333-4333-8333-333333333333";

  it("moves a login or a note to the trash, checks after a sync that the vault no longer lists it, and answers no secret", async () => {
    const { call, trash, trashes, syncs } = await connected();
    const out = await call("delete_item", { id: ID });
    expect(out).toEqual({ id: ID, kind: "login", name: "Forum login", collections: ["Agents"], trashed: true, restorableDays: 30 });
    expect(trashes).toEqual([ID]);
    expect(trash.has(ID)).toBe(true);
    expect(syncs).toEqual([undefined, true]);
    expect(JSON.stringify(out)).not.toMatch(/s3cret|GEZDGNBV|1234/);
    expect((await call("find_logins", { search: "Forum" })).count).toBe(0);

    expect(await call("delete_item", { id: NOTE })).toMatchObject({ kind: "note", trashed: true });
  });

  it("answers that an item is already in the trash, and sends nothing, however often it is asked", async () => {
    const { call, trashes } = await connected();
    expect(idempotentWrites(POLICY)).toEqual(["delete_item", "move_item"]);
    expect((await call("delete_item", { id: ID })).trashed).toBe(true);
    for (let i = 0; i < 2; i++) expect(await call("delete_item", { id: ID })).toMatchObject({ trashed: false, restorableDays: 30 });
    expect(trashes).toEqual([ID]);
  });

  it("refuses an item in the account's own vault, or in no collection the account sees, and sends nothing", async () => {
    const { call, items, trashes } = await connected();
    items.set(PERSONAL, login({ id: PERSONAL, name: "Personal login", organizationId: null, collectionIds: [] }));
    items.set(HIDDEN, login({ id: HIDDEN, name: "Hidden login", collectionIds: ["c-elsewhere"] }));
    expect((await call("delete_item", { id: PERSONAL })).error).toMatchObject({ kind: "input", message: expect.stringContaining("Personal login is in the account's own vault") });
    expect((await call("delete_item", { id: HIDDEN })).error).toMatchObject({ kind: "input", message: expect.stringContaining("Hidden login is in none of the collections") });
    expect((await call("delete_item", { id: "99999999-9999-4999-8999-999999999999" })).error).toMatchObject({ kind: "not_found" });
    expect(trashes).toEqual([]);
  });

  it("fails, naming the item, when the vault still lists it after the delete", async () => {
    const ignoring = (v: VaultPort): VaultPort => ({ ...v, trashItem: async () => undefined });
    const { call } = await connected(INBOX, ignoring);
    expect((await call("delete_item", { id: ID })).error).toMatchObject({
      kind: "cli",
      message: "Forum login was sent to the trash, but after a sync Bitwarden still lists it; check it in the web vault",
    });
  });
});

describe("check_exposed", () => {
  it("counts a breached password, sending only five characters of its hash and answering no secret", async () => {
    const { call, ranges, syncs } = await connected();
    const out = await call("check_exposed", { id: ID });
    expect(out).toEqual({ id: ID, name: "Forum login", username: "bot@example.com", exposed: true, count: 42 });
    expect(ranges).toEqual([SECRET_SHA1.slice(0, 5)]);
    expect(syncs).toEqual([undefined]);
    const text = JSON.stringify(out);
    expect(text).not.toContain("s3cret");
    expect(text).not.toContain(SECRET_SHA1.slice(5));
  });

  it("answers 0 for a password the range does not hold, or holds only as padding", async () => {
    const { call } = await connected(INBOX, (v) => v, async () => `${"0".repeat(35)}:0\n${"1".repeat(35)}:7`);
    expect(await call("check_exposed", { id: ID })).toMatchObject({ exposed: false, count: 0 });
  });

  it("checks the previous password on request, and refuses a note or a login without one", async () => {
    const { call, ranges } = await connected();
    await call("update_login", { id: ID, rotate_password: true });
    expect(await call("check_exposed", { id: ID, previous: true })).toMatchObject({ previous: true, exposed: true, count: 42 });
    expect(ranges).toEqual([SECRET_SHA1.slice(0, 5)]);
    expect((await call("check_exposed", { id: NOTE })).error).toMatchObject({ kind: "input", message: expect.stringContaining("secure note") });
  });

  it("says when Have I Been Pwned cannot be read, or answers something else", async () => {
    const down = await connected(INBOX, (v) => v, async () => fail(unavailable("Have I Been Pwned answered 503")));
    expect((await down.call("check_exposed", { id: ID })).error).toMatchObject({ kind: "unavailable", remedy: expect.stringContaining("api.pwnedpasswords.com") });
    const odd = await connected(INBOX, (v) => v, async () => "<html>maintenance</html>");
    expect((await odd.call("check_exposed", { id: ID })).error).toMatchObject({ kind: "unavailable" });
  });

  it("asks the range API for the prefix alone, with padding, and nothing else", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      seen.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
      return new Response(RANGE, { status: 200 });
    });
    try {
      expect(await makePwnedRange()("ABCDE")).toBe(RANGE);
      expect(seen).toEqual([{ url: "https://api.pwnedpasswords.com/range/ABCDE", headers: { "Add-Padding": "true", "User-Agent": "foreverworks-mcp-bitwarden" } }]);
      expect(await makePwnedRange()("abcdef").catch((thrown: unknown) => asAppError(thrown))).toMatchObject({ kind: "unavailable" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the tool surface", () => {
  it("lists the same tools, arguments and descriptions as the snapshot", async () => {
    const { client } = await connected();
    const { tools } = await client.listTools();
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot("./tools.snapshot.json");
  });

  it("classifies every tool it registers, and nothing else", () => {
    const deps = buildDeps({});
    expect(() => checkPolicy("bitwarden", (server) => registerAll(server, deps), POLICY)).not.toThrow();
  });

  it("starts without credentials and fails a call with a config error, not a crash", async () => {
    const deps = buildDeps({});
    await expect(deps.vault.status()).rejects.toBeDefined();
  });
});

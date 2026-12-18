import { memoize } from "@foreverworks/mcp-kit";
import type { z } from "zod";

import type { VaultPort } from "../app/ports.js";
import { authError, cliError, fail, inputError, notFound, outcomeUnknown } from "../domain/errors.js";
import type { LoginDraft, NoteDraft } from "../domain/schema.js";
import type { Credentials } from "./credentials.js";
import { bwMessage, failed, type BwResult, type RunBw } from "./bw/run.js";
import {
  collectionOf,
  collectionWire,
  itemPayload,
  itemWire,
  fieldEditPayload,
  LOGIN_TYPE,
  SECURE_NOTE_TYPE,
  loginOf,
  noteEditPayload,
  notePayload,
  organizationOf,
  organizationWire,
  passkeysAfter,
  statusOf,
  statusWire,
} from "./bw/wire.js";

/** A sync at most this often before a read: edits in the web vault show within half a minute, and a search does not pay 3 s for nothing. */
const SYNC_EVERY_MS = 30_000;
/** Collections and organisations change by hand, rarely. */
const LISTS_TTL_MS = 5 * 60_000;
/** An item id as the CLI prints it. `bw get item` also accepts a search term, which could answer with a different item. */
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The CLI's words when the session key is gone (another process locked it, the CLI was updated). */
const SESSION_GONE = /vault is locked|not logged in|session key is invalid/i;

export type BwVaultOptions = {
  readonly run: RunBw;
  readonly credentials: () => Promise<Credentials>;
  /** A self-hosted or EU server; unset means bitwarden.com. */
  readonly serverUrl: string | undefined;
  readonly now: () => number;
};

const parsed = <S extends z.ZodType>(result: BwResult, schema: S): z.infer<S> => {
  if (result.code !== 0) return failed(result);
  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    return fail(cliError("bw answered with something that is not JSON"));
  }
  const checked = schema.safeParse(json);
  return checked.success ? checked.data : fail(cliError(`bw's JSON changed shape: ${checked.error.issues[0]?.message ?? "unknown"}`));
};

const checkId = (id: string): void => {
  if (!ID.test(id)) fail(inputError(`${id} is not an item id; find_logins gives them`));
};

/**
 * The vault through the official CLI. It holds ONE piece of state, the session
 * key from `bw unlock`, in this process's memory; losing it (a restart) costs
 * one login and one unlock on the next call.
 *
 * Every `bw unlock` stores the vault's key in data.json under a NEW session
 * key, and the key any earlier unlock handed out stops opening it: `bw status`
 * then answers "locked" and every other command "Vault is locked.". So calls
 * that find no key share one unlock rather than each running its own (the
 * one whose key went stale would answer "the vault is locked after
 * unlocking"), and a call whose key went
 * stale drops it only if no other call has replaced it already.
 */
export const makeBwVault = ({ run, credentials, serverUrl, now }: BwVaultOptions): VaultPort => {
  let session: string | undefined;
  let unlocking: Promise<string> | undefined;
  let lastSyncAt = 0;

  const unlock = async (): Promise<string> => {
    const creds = await credentials();
    const status = parsed(await run(["status"]), statusWire);
    if (status.status === "unauthenticated") {
      if (serverUrl !== undefined) {
        const configured = await run(["config", "server", serverUrl]);
        if (configured.code !== 0) failed(configured);
      }
      const login = await run(["login", "--apikey"], { env: { BW_CLIENTID: creds.clientId, BW_CLIENTSECRET: creds.clientSecret } });
      if (login.code !== 0) fail(authError(`bw login --apikey: ${bwMessage(login)}`));
    }
    const unlocked = await run(["unlock", "--passwordenv", "BW_MASTER_PASSWORD", "--raw"], { env: { BW_MASTER_PASSWORD: creds.masterPassword } });
    const key = unlocked.stdout.trim();
    if (unlocked.code !== 0 || key === "") fail(authError(`bw unlock: ${bwMessage(unlocked)}`));
    return key;
  };

  /** The key every call uses: the one held, else the unlock in flight, else a new one; a refused unlock fails every call waiting on it. */
  const sessionKey = (): Promise<string> => {
    if (session !== undefined) return Promise.resolve(session);
    unlocking ??= unlock()
      .then((key) => (session = key))
      .finally(() => (unlocking = undefined));
    return unlocking;
  };

  /** Use the key; when the CLI says it no longer opens the vault, once more with a new one. */
  const sessioned = async <T>(use: (key: string) => Promise<T>, stale: (value: T) => boolean): Promise<T> => {
    const key = await sessionKey();
    const value = await use(key);
    if (!stale(value)) return value;
    if (session === key) session = undefined;
    return use(await sessionKey());
  };

  /** Run with the session, unlocking first if needed, and once more if the CLI says the session is gone. */
  const withSession = (args: readonly string[], input?: string): Promise<BwResult> =>
    sessioned(
      (key) => run(args, { env: { BW_SESSION: key }, ...(input === undefined ? {} : { input }) }),
      (result) => result.code !== 0 && SESSION_GONE.test(bwMessage(result)),
    );

  /** A login or a secure note to read; to edit, the kind its edit works on (`login`: passkeys and logins; `note`: a note's name and notes). */
  const getItem = async (id: string, use: "read" | "login" | "note" = "read") => {
    checkId(id);
    const result = await withSession(["get", "item", id]);
    if (result.code !== 0 && /not found/i.test(bwMessage(result))) return fail(notFound(`no item ${id}`));
    const item = parsed(result, itemWire);
    if (use === "read" && (item.type === LOGIN_TYPE || item.type === SECURE_NOTE_TYPE)) return item;
    if (use === "login" && item.type === LOGIN_TYPE) return item;
    if (use === "note" && item.type === SECURE_NOTE_TYPE) return item;
    if (use === "login" && item.type === SECURE_NOTE_TYPE) return fail(inputError(`item ${id} is a secure note: a login's edit does not apply to it`));
    if (use === "note" && item.type === LOGIN_TYPE) return fail(inputError(`item ${id} is a login, not a secure note`));
    return fail(notFound(`item ${id} is not a login or a secure note`));
  };

  /** The base64 JSON `bw create` and `bw edit` read; it goes in on stdin, like every payload here. */
  const encoded = (payload: unknown): string => Buffer.from(JSON.stringify(payload), "utf8").toString("base64");

  /**
   * A note's edits, one at a time: each sends the whole item back, so one that read the note before another's
   * write landed would put the old value back over the new.
   */
  let lastEdit: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(edit: () => Promise<T>): Promise<T> => {
    const next = lastEdit.then(edit);
    lastEdit = next.catch(() => undefined);
    return next;
  };

  const collections = memoize(LISTS_TTL_MS, async (_all: "all") =>
    parsed(await withSession(["list", "collections"]), collectionWire.array()).map(collectionOf),
  );
  const organizations = memoize(LISTS_TTL_MS, async (_all: "all") =>
    parsed(await withSession(["list", "organizations"]), organizationWire.array()).map(organizationOf),
  );

  return {
    // `bw status` exits 0 with a stale key and says "locked": that is the CLI's word that the key went stale.
    status: () =>
      sessioned(
        async (key) => statusOf(parsed(await run(["status"], { env: { BW_SESSION: key } }), statusWire)),
        (status) => status.status !== "unlocked",
      ),
    sync: async (options) => {
      if (options?.force !== true && now() - lastSyncAt < SYNC_EVERY_MS) return;
      const result = await withSession(["sync"]);
      if (result.code !== 0) failed(result);
      lastSyncAt = now();
    },
    listLogins: async (filter) => {
      const args = ["list", "items", ...(filter.search ? ["--search", filter.search] : []), ...(filter.url ? ["--url", filter.url] : [])];
      return parsed(await withSession(args), itemWire.array())
        .filter((item) => item.type === LOGIN_TYPE || item.type === SECURE_NOTE_TYPE)
        .map(loginOf);
    },
    getLogin: async (id) => loginOf(await getItem(id)),
    createLogin: async (draft: LoginDraft) => loginOf(parsed(await withSession(["create", "item"], encoded(itemPayload(draft))), itemWire)),
    editLogin: async (id, draft) => {
      const base = await getItem(id, "login");
      return loginOf(parsed(await withSession(["edit", "item", id], encoded(itemPayload(draft, base))), itemWire));
    },
    createNote: async (draft: NoteDraft) => loginOf(parsed(await withSession(["create", "item"], encoded(notePayload(draft))), itemWire)),
    editNote: (id, change) =>
      inTurn(async () => {
        const base = await getItem(id, "note");
        return loginOf(parsed(await withSession(["edit", "item", id], encoded(noteEditPayload(base, change))), itemWire));
      }),
    // Once `bw edit` has run, a failure (a timeout, a lost connection) does not say whether Bitwarden took the edit.
    replaceNoteField: (id, field, value) =>
      inTurn(async () => {
        const edit = fieldEditPayload(await getItem(id, "note"), field, value);
        if ("refused" in edit) return fail(inputError(edit.refused));
        const result = await withSession(["edit", "item", id], encoded(edit.payload));
        if (result.code !== 0) fail(outcomeUnknown(`the edit of field ${field} on note ${id} failed, and Bitwarden may or may not have stored the new value: ${bwMessage(result)}`));
      }),
    // `bw edit item-collections <id>` takes a JSON array of collection ids and no --organizationid (CLI 2026.10.0
    // reads that option for org-collection only). It prints the item, but goes through the SDK and clears the CLI's
    // cache on the way, so the use case reads the item back after a forced sync rather than trusting that answer.
    moveItem: async (id, collectionIds) => {
      checkId(id);
      const result = await withSession(["edit", "item-collections", id], encoded(collectionIds));
      if (result.code !== 0 && /not found/i.test(bwMessage(result))) return fail(notFound(`no item ${id}`));
      if (result.code !== 0) failed(result);
    },
    // `bw delete item <id>` without --permanent sets the item's deletedDate: it goes to the trash, and `bw list items`
    // leaves it out from then on. --permanent is never passed.
    trashItem: async (id) => {
      checkId(id);
      const result = await withSession(["delete", "item", id]);
      if (result.code !== 0 && /not found/i.test(bwMessage(result))) return fail(notFound(`no item ${id}`));
      if (result.code !== 0) failed(result);
    },
    // `bw edit item` replaces the login with what it is given (CipherExport.toView builds a new LoginView), so a
    // payload without `fido2Credentials` would drop every passkey: the edit starts from the item as read.
    setPasskeys: async (id, passkeys) => {
      const base = await getItem(id, "login");
      const login = (base.login ?? {}) as Record<string, unknown>;
      const stored = Array.isArray(login["fido2Credentials"]) ? (login["fido2Credentials"] as unknown[]) : [];
      const payload = { ...base, login: { ...login, fido2Credentials: passkeysAfter(stored, passkeys) } };
      return loginOf(parsed(await withSession(["edit", "item", id], encoded(payload)), itemWire));
    },
    collections: () => collections("all"),
    organizations: () => organizations("all"),
  };
};

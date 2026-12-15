import type { FileSource } from "@foreverworks/mcp-kit";

import { asAppError, cliError, fail, inputError, outcomeUnknown } from "../../domain/errors.js";
import { fieldFromFile, fieldTooLong, historyTooLong, notesTooLong, previousValue, repeatedNames } from "../../domain/note.js";
import type { Field, Login } from "../../domain/schema.js";
import { collectionNames, summaryOf } from "../../domain/views.js";
import type { Deps } from "../ports.js";
import { fieldNamed } from "./logins.js";
import { placeFor } from "./place.js";

/** One custom field's value, for a new note or an existing one: its value typed into the call, or read from a file so a long secret is never retyped. */
export type NewNoteField = {
  readonly name: string;
  readonly value?: string;
  readonly file?: FileSource;
  readonly hidden: boolean;
};

export type NewNote = {
  readonly name: string;
  /** Plain text: get_login shows it to anyone who reads the note. */
  readonly notes?: string;
  readonly fields: readonly NewNoteField[];
  readonly collection?: string;
};

/** A field ready to store, and for one read from a file, the file's checksum and size. */
type Taken = { readonly field: Field; readonly file?: { readonly sha256: string; readonly size: number } };

const fits = (problem: string | undefined): void => {
  if (problem !== undefined) fail(inputError(problem));
};

const takeField = async (deps: Deps, given: NewNoteField): Promise<Taken> => {
  const name = given.name.trim();
  if ((given.value === undefined) === (given.file === undefined)) return fail(inputError(`field ${name}: give value or file, exactly one`));
  if (given.file === undefined) {
    const value = given.value as string;
    fits(fieldTooLong(name, value));
    return { field: { name, value, hidden: given.hidden } };
  }
  const read = await deps.readInput(given.file);
  const text = fieldFromFile(read.bytes);
  if ("refused" in text) return fail(inputError(`field ${name}: ${text.refused}`));
  fits(fieldTooLong(name, text.text));
  return { field: { name, value: text.text, hidden: given.hidden }, file: { sha256: read.sha256, size: read.size } };
};

/** What differs between the note as sent and as the vault read it back, or `undefined` when nothing does. */
const storedDifferently = (created: Login, notes: string | null, taken: readonly Taken[]): string | undefined => {
  if (created.notes !== notes) return "its notes";
  const differs = taken.filter(({ field }) => {
    const stored = created.fields.filter((f) => f.name === field.name);
    return stored.length !== 1 || stored[0]!.value !== field.value || stored[0]!.hidden !== field.hidden;
  });
  return differs.length === 0 ? undefined : `field ${differs.map((t) => t.field.name).join(", ")}`;
};

/**
 * A new secure note, for a secret that is not a login: a service account's key
 * file, an API token, a licence. Each secret goes in a custom field, hidden by
 * default, so get_login names it without its value and get_field hands it out.
 * Every file is read and every limit checked before anything is sent; what the
 * vault stored is read back and compared with what was sent. The result names
 * each field with its length, and a file's SHA-256 and size, never a value.
 */
export const createNote = async (deps: Deps, args: NewNote) => {
  if (args.fields.length === 0) return fail(inputError("a note keeps its secret in a field: give at least one in fields"));
  const twice = repeatedNames(args.fields.map((f) => f.name));
  if (twice.length > 0) return fail(inputError(`field names must differ (get_field finds one by name, ignoring case): ${twice.join(", ")}`));
  const notes = args.notes === undefined || args.notes === "" ? null : args.notes;
  if (notes !== null) fits(notesTooLong(notes));
  const taken: Taken[] = [];
  for (const field of args.fields) taken.push(await takeField(deps, field));
  const place = await placeFor(deps, args.collection);
  const created = await deps.vault.createNote({ name: args.name, ...place, notes, fields: taken.map((t) => t.field) });
  const differs = storedDifferently(created, notes, taken);
  if (differs !== undefined) {
    return fail(cliError(`note ${created.id} was created, but the vault read back ${differs} differently from what was sent; check it in the web vault`));
  }
  return {
    ...summaryOf(created, await deps.vault.collections()),
    ...(notes === null ? {} : { notesLength: [...notes].length }),
    fields: taken.map(({ field, file }) => ({
      name: field.name,
      hidden: field.hidden,
      length: [...(field.value ?? "")].length,
      ...(file === undefined ? {} : { fromFile: { sha256: file.sha256, size: file.size } }),
    })),
  };
};

export type FieldReplacement = { readonly id: string; readonly field: string; readonly value?: string; readonly file?: FileSource };

/** What of the note is not as it should be after the edit: the field without the value sent, or anything else changed. */
const changedBeyond = (before: Login, after: Login, field: Field): string[] => {
  const others = (note: Login): string => JSON.stringify(note.fields.filter((f) => f.name !== field.name));
  const kept = after.fields.filter((f) => f.name === field.name);
  return [
    ["its name", after.name === before.name],
    ["its notes", after.notes === before.notes],
    ["its collections", JSON.stringify([...after.collectionIds].sort()) === JSON.stringify([...before.collectionIds].sort())],
    ["its other fields", others(after) === others(before)],
    [`field ${field.name}`, kept.length === 1 && kept[0]!.value === field.value && kept[0]!.hidden === field.hidden],
  ].flatMap(([what, same]) => (same === true ? [] : [what as string]));
};

/**
 * Puts a new value in one field of a secure note that exists, so a rotated
 * secret stays in the note people already know. Everything else on the note
 * stays. The vault is synced first (the edit sends the whole note back, so it
 * must start from what Bitwarden holds) and again after, and the note read
 * back: the answer, and its SHA-256, are of what Bitwarden holds. A hidden
 * field's replaced value stays in the item's history, where get_field with
 * `previous` reads it; `previousKept` says whether it is there.
 */
export const replaceNoteField = async (deps: Deps, args: FieldReplacement) => {
  await deps.vault.sync({ force: true });
  const before = await deps.vault.getLogin(args.id);
  if (before.kind !== "note") {
    return fail(inputError(`${before.name} is a login, not a secure note: update_login changes its password or authenticator key, and its custom fields change in the web vault`));
  }
  const current = fieldNamed(before, args.field);
  const { field: next } = await takeField(deps, { name: current.name, hidden: current.hidden, ...(args.value === undefined ? {} : { value: args.value }), ...(args.file === undefined ? {} : { file: args.file }) });
  const field: Field = { ...next, name: current.name };
  const old = current.value ?? "";
  const valueChanged = field.value !== old;
  if (valueChanged && current.hidden && old !== "") fits(historyTooLong(current.name, old));
  // Read before the edit, so that nothing but the read-back can fail after it.
  const collections = await deps.vault.collections();
  await deps.vault.replaceNoteField(before.id, current.name, field.value ?? "");
  const after = await deps.vault
    .sync({ force: true })
    .then(() => deps.vault.getLogin(before.id))
    .catch((thrown: unknown) => fail(outcomeUnknown(`field ${current.name} of note ${before.id} was sent and accepted, but reading the note back failed: ${asAppError(thrown)?.message ?? String(thrown)}`)));
  const differs = changedBeyond(before, after, field);
  if (differs.length > 0) {
    return fail(outcomeUnknown(`field ${current.name} of note ${before.id} was sent, but after a sync Bitwarden holds something else than expected in ${differs.join(", ")}`));
  }
  const stored = fieldNamed(after, current.name).value ?? "";
  return {
    id: after.id,
    name: after.name,
    collections: collectionNames(after.collectionIds, collections),
    field: current.name,
    hidden: current.hidden,
    length: [...stored].length,
    sha256: deps.sha256(stored),
    valueChanged,
    ...(valueChanged && old !== "" ? { previousKept: previousValue(after, current.name)?.value === old } : {}),
    revisionDate: after.revisionDate,
  };
};

import type { Failure } from "../app/ports.js";
import type { Catalogue } from "./datagov.js";

/**
 * What a snapshot was built from, as its pointer records it (`source`): the
 * files the catalogue listed, each with the time data.gov.ro says it last
 * changed, and the operators it held. A later build that finds the catalogue
 * unchanged has nothing to build. Pure.
 */
export type SnapshotSource = {
  readonly checked_at: string;
  /** Every dataset's id, with a timetable or without. */
  readonly operators: readonly string[];
  readonly timetables: readonly { readonly operator: string; readonly name: string; readonly url: string; readonly modified: string }[];
  /** Files that could not be read: present only when some could not, so that such a build is never taken for a complete one. */
  readonly failures?: readonly { readonly operator: string; readonly file: string; readonly message: string }[];
};

export const sourceOf = (catalogue: Catalogue, checkedAt: number, failures: readonly Failure[]): SnapshotSource => ({
  checked_at: new Date(checkedAt).toISOString(),
  operators: [...new Set([...catalogue.wanted.map((w) => w.operator.id), ...catalogue.skipped.map((s) => s.operator.id)])].sort(),
  timetables: catalogue.wanted
    .map((w) => ({ operator: w.operator.id, name: w.name, url: w.url, modified: w.modified }))
    .sort((a, b) => a.operator.localeCompare(b.operator) || a.url.localeCompare(b.url)),
  ...(failures.length > 0 ? { failures: failures.map((f) => ({ operator: f.operator.id, file: f.resource, message: f.message })) } : {}),
});

const keyOf = (t: { readonly operator: string; readonly url: string; readonly modified: string }): string => `${t.operator}\n${t.url}\n${t.modified}`;

/**
 * Whether a live pointer's `source` is what the catalogue lists now: the same
 * operators, the same files (address and last change), and no file that
 * failed to read. Anything that is not a source this code wrote is "no".
 */
export const sameSource = (current: unknown, catalogue: Catalogue): boolean => {
  const live = current as Partial<SnapshotSource> | null | undefined;
  if (live === null || typeof live !== "object" || !Array.isArray(live.operators) || !Array.isArray(live.timetables)) return false;
  if (live.failures !== undefined && live.failures.length > 0) return false;
  const now = sourceOf(catalogue, 0, []);
  const operators = new Set(live.operators as readonly unknown[]);
  if (operators.size !== now.operators.length || !now.operators.every((id) => operators.has(id))) return false;
  const files = new Set((live.timetables as readonly { operator: string; url: string; modified: string }[]).map(keyOf));
  return files.size === now.timetables.length && live.timetables.length === now.timetables.length && now.timetables.every((t) => files.has(keyOf(t)));
};

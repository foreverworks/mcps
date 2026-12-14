import { z } from "zod";

import { configError, describeFailure, fail } from "../domain/errors.js";
import { SOURCE_KIND_NAMES, sourceKindNamed } from "../domain/sources/index.js";
import { NAMED_RULES, rekey, type MigrationRule } from "../domain/sources/migration.js";
import type { Deps, MigrationStatus, SourceMigration } from "./ports.js";
import { SYSTEM_SCOPE } from "./systemScope.js";
import { COLLECTION_NAME } from "./usecases/collections.js";

/**
 * RAG_SOURCE_MIGRATION_FILE: a JSON list that gives collections made before source kinds their kind, in place,
 * keeping their embeddings. Each entry names a collection, its kind, and how its sources become references:
 *
 *   [{"collection": "docs", "source_kind": "file", "from": "/", "to": "file:/"},
 *    {"collection": "issues", "source_kind": "github-issue", "rule": "github-issue-path"},
 *    {"collection": "acts", "source_kind": "legislatie", "rule": "legislatie-url"}]
 *
 * `from` and `to` rewrite a prefix (rule "prefix", the default); a named rule maps a shape a prefix cannot
 * (domain/sources/migration.ts). A snapshot is migrated by an entry of its own, like its origin's.
 */

export type MigrationEntry = { readonly collection: string; readonly sourceKind: string; readonly rule: MigrationRule };

export type MigrationPlan = { readonly file: string; readonly entries: readonly MigrationEntry[] };

const Entry = z.strictObject({
  collection: z.string().trim().regex(COLLECTION_NAME, "lowercase letters, digits, - and _, at most 63, starting with a letter or digit"),
  source_kind: z.enum(SOURCE_KIND_NAMES),
  rule: z.enum(["prefix", ...(Object.keys(NAMED_RULES) as (keyof typeof NAMED_RULES)[])]).optional(),
  from: z.string().min(1).optional(),
  to: z.string().min(1).optional(),
});

/** The plan's text as entries, or a `config` failure that names what is wrong, so a server given a bad plan stops at start. */
export const parseMigrationPlan = (text: string, file: string, variable = "RAG_SOURCE_MIGRATION_FILE"): MigrationPlan => {
  const bad = (why: string): never => fail(configError(`${variable} cannot be used: ${why}`, variable));
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bad("it is not JSON");
  }
  const parsed = z.array(Entry).safeParse(raw);
  if (!parsed.success) return bad(parsed.error.issues.map((i) => `${i.path.length === 0 ? "the file" : i.path.join(".")}: ${i.message}`).join("; "));
  const seen = new Set<string>();
  const entries = parsed.data.map((e, i): MigrationEntry => {
    if (seen.has(e.collection)) return bad(`${i}: collection "${e.collection}" is named twice`);
    seen.add(e.collection);
    const rule = e.rule ?? "prefix";
    if (rule === "prefix") {
      if (e.from === undefined || e.to === undefined) return bad(`${i}: a prefix rewrite takes from and to`);
      if (!e.to.startsWith(`${e.source_kind}:`)) return bad(`${i}: to "${e.to}" does not start with ${e.source_kind}:, so no source it gives is a ${e.source_kind} reference`);
      return { collection: e.collection, sourceKind: e.source_kind, rule: { rule, from: e.from, to: e.to } };
    }
    if (e.from !== undefined || e.to !== undefined) return bad(`${i}: rule ${rule} takes no from or to`);
    if (NAMED_RULES[rule] !== e.source_kind) return bad(`${i}: rule ${rule} gives ${NAMED_RULES[rule]} references, not ${e.source_kind} ones`);
    return { collection: e.collection, sourceKind: e.source_kind, rule: { rule } };
  });
  return { file, entries };
};

const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 30 * 60_000;

type Entry = MigrationStatus["entries"][number];

/**
 * Applies a plan, entry by entry, one transaction per collection (infra/store.ts, migrateCollection): a
 * collection that already has a kind is passed over, so running it at every start changes nothing after the
 * first. A source the entry cannot map refuses that collection alone, changing nothing in it, and health
 * names it; such an entry is not tried again until the next start, with a corrected plan. An entry the
 * database failed (it did not answer, say) is tried again, after a minute and then less and less often.
 */
export const makeMigration = (options: {
  readonly deps: Pick<Deps, "store" | "now">;
  readonly plan: MigrationPlan;
  readonly log?: (line: Readonly<Record<string, unknown>>) => void;
  readonly retryMs?: number;
  readonly setTimer?: (run: () => void, ms: number) => { readonly clear: () => void };
}): SourceMigration => {
  const { deps, plan } = options;
  const log = options.log ?? ((line) => process.stderr.write(`${JSON.stringify(line)}\n`));
  const setTimer =
    options.setTimer ??
    ((run, ms) => {
      const timer = setTimeout(run, ms);
      timer.unref();
      return { clear: () => clearTimeout(timer) };
    });
  let entries: Entry[] = plan.entries.map((e) => ({ collection: e.collection, source_kind: e.sourceKind, rule: e.rule.rule, status: "pending" }));
  let running = false;
  let delay = options.retryMs ?? FIRST_RETRY_MS;
  let timer: { readonly clear: () => void } | undefined;
  let stopped = false;

  const apply = async (index: number): Promise<boolean> => {
    const entry = plan.entries[index] as MigrationEntry;
    const kind = sourceKindNamed(entry.sourceKind);
    const head = { collection: entry.collection, source_kind: entry.sourceKind, rule: entry.rule.rule };
    const at = deps.now().toISOString();
    let next: Entry;
    let again = false;
    if (kind === undefined) next = { ...head, status: "failed", error: `"${entry.sourceKind}" is not a source kind`, at };
    else {
      try {
        const outcome = await deps.store.migrateCollection(SYSTEM_SCOPE, entry.collection, kind.name, (source) => rekey(kind, entry.rule, source));
        switch (outcome.status) {
          case "migrated":
            next = { ...head, status: "migrated", documents: outcome.documents, chunks: outcome.chunks, at };
            break;
          case "already":
            next =
              outcome.source_kind === entry.sourceKind
                ? { ...head, status: "already", at }
                : { ...head, status: "failed", error: `the collection already holds ${outcome.source_kind} documents, and the plan says ${entry.sourceKind}`, at };
            break;
          case "missing":
            next = { ...head, status: "missing", at };
            break;
          case "refused":
            next = { ...head, status: "failed", error: outcome.error, at };
            break;
        }
      } catch (thrown) {
        again = true;
        next = { ...head, status: "failed", error: describeFailure(thrown), at, retry_at: new Date(deps.now().getTime() + delay).toISOString() };
      }
    }
    entries = entries.map((e, i) => (i === index ? next : e));
    log({ event: "source_migration", ...next });
    return again;
  };

  const pass = async (indexes: readonly number[]): Promise<void> => {
    running = true;
    const failed: number[] = [];
    try {
      for (const index of indexes) if (!stopped && (await apply(index))) failed.push(index);
    } finally {
      running = false;
    }
    if (failed.length === 0 || stopped) return;
    timer = setTimer(() => {
      timer = undefined;
      void pass(failed);
    }, delay);
    delay = Math.min(delay * 2, MAX_RETRY_MS);
  };

  return {
    run: () => pass(plan.entries.map((_, i) => i)),
    stop: () => {
      stopped = true;
      timer?.clear();
    },
    status: () => ({ file: plan.file, running, entries }),
  };
};

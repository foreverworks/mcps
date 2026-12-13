import { fail } from "../../domain/errors.js";
import { type EntityOperations, lookup, operationsOf, type OperationEntry, type Procedure } from "../../domain/procedures.js";
import type { ProceduresPort, ProceduresSnapshot } from "../ports.js";

/**
 * What ONRC asks for each operation, from the published dataset. These read
 * no portal and need no session: the data is public and the same for
 * everyone, so they answer when nobody is signed in.
 */

const NOT_LEGAL_ADVICE = "Not legal advice: the registrar decides what a filing needs, and the office's own page and forms govern.";

/** "3 hours", "2 days": how long ago, as a sentence can say it. */
export const ago = (seconds: number): string => {
  const minutes = Math.max(0, Math.round(seconds / 60));
  if (minutes < 90) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(seconds / 3600);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
};

/** Which dataset revision an answer came from and how old it is, so a reader can tell fresh from kept. */
export const datasetOf = (snapshot: ProceduresSnapshot, now: number) => ({
  name: snapshot.dataset,
  revision: snapshot.revision,
  fetched_at: new Date(snapshot.fetchedAt * 1000).toISOString(),
  checked_at: new Date(snapshot.checkedAt * 1000).toISOString(),
  ...(snapshot.stale === undefined ? {} : { stale: `${snapshot.stale}; this revision was fetched ${ago(now - snapshot.fetchedAt)} ago` }),
});

export type OperationsAnswer = { readonly dataset: ReturnType<typeof datasetOf>; readonly entities: readonly EntityOperations[] };

export const listOperations = async (deps: { readonly procedures: ProceduresPort; readonly now: () => number }): Promise<OperationsAnswer> => {
  const snapshot = await deps.procedures.load();
  return { dataset: datasetOf(snapshot, deps.now()), entities: operationsOf(snapshot.procedures) };
};

const knownText = (known: readonly OperationEntry[]): string => known.map((o) => `${o.operation} (${o.title})`).join("; ");

const answerOf = (p: Procedure, dataset: ReturnType<typeof datasetOf>) => ({
  entity: p.entity,
  operation: p.operation,
  title: p.title,
  source_url: p.sourceUrl,
  ...(p.readFrom === undefined ? {} : { read_from: p.readFrom }),
  observed_at: p.observedAt,
  documents: p.documents,
  // A list the page did not give is left out, never sent empty: no fee listed is not a statement that there is none.
  ...(p.fees.length === 0 ? {} : { fees: p.fees }),
  ...(p.legalBasis.length === 0 ? {} : { legal_basis: p.legalBasis }),
  ...(p.notes.length === 0 ? {} : { notes: p.notes }),
  dataset,
  notice: NOT_LEGAL_ADVICE,
});

export type RequirementsAnswer = ReturnType<typeof answerOf>;

export const requirements = async (deps: { readonly procedures: ProceduresPort; readonly now: () => number }, args: { readonly entity: string; readonly operation: string }): Promise<RequirementsAnswer> => {
  const snapshot = await deps.procedures.load();
  const found = lookup(snapshot.procedures, args.entity, args.operation);
  switch (found.kind) {
    case "found":
      return answerOf(found.procedure, datasetOf(snapshot, deps.now()));
    case "unknown_entity":
      return fail({
        kind: "unknown_procedure",
        message: `no entity type "${args.entity}" in the dataset; it holds ${found.known.map((g) => g.entity).join(", ")}. Operations: ${found.known.map((g) => `${g.entity}: ${knownText(g.operations)}`).join(" | ")}`,
      });
    case "unknown_operation":
      return fail({ kind: "unknown_procedure", message: `no operation "${args.operation}" for ${found.entity}; the known ones are: ${knownText(found.known)}` });
  }
};

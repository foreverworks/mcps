import { fail } from "../../domain/errors.js";
import { notIndexed, type Scope } from "../../domain/scope.js";
import { rank, SAMPLE_CHUNKS } from "../../domain/similar.js";
import { passes } from "../../domain/sources/where.js";
import type { Deps } from "../ports.js";
import { documentNamed, findCollection } from "./collections.js";
import { documentFields, filterFor } from "./search.js";

export type SimilarArgs = {
  readonly collection: string;
  readonly source: string;
  readonly limit: number;
  readonly minScore: number;
  readonly candidates: number;
  /** Conditions on the found documents' metadata, as search takes them. */
  readonly where?: unknown;
  /** The day whose versions a kind with intervals is compared at; today when not given. */
  readonly asOf?: string | undefined;
};

/**
 * The documents of a collection that say most nearly what one of its documents
 * says. The stored vectors are compared, so no model is called: the candidates
 * are the documents holding the nearest chunks of the source's chunks (through
 * the collection's own vector index), and each is then scored exactly against
 * the source (domain/similar.ts). A source or a candidate of more than
 * SAMPLE_CHUNKS chunks is compared by that many spread evenly through it, and
 * the reply says which (`sampled`, for the source and for each result).
 * `where` and `as_of` keep the found documents that pass them, as search does,
 * before the best are taken.
 */
export const similar = async (deps: Pick<Deps, "store"> & { readonly now?: (() => Date) | undefined }, scope: Scope, args: SimilarArgs) => {
  const collection = await findCollection(deps, scope, args.collection);
  const document = await documentNamed(deps, scope, args.collection, args.source);
  if (document === undefined) return fail(notIndexed(args.source, args.collection));
  const source = document.source;
  const filter = filterFor([collection], args.where, args.asOf, deps.now?.() ?? new Date());
  const found = await deps.store.similar(scope, { collection: args.collection, source, candidates: args.candidates, sample: SAMPLE_CHUNKS });
  const infos = await deps.store.documentInfos(scope, args.collection, found.documents.map((d) => d.source));
  const kept = filter === undefined ? found.documents : found.documents.filter((d) => { const info = infos.get(d.source); return info !== undefined && passes(info, filter); });
  return {
    collection: args.collection,
    source,
    ...documentFields(document),
    chunks: found.chunks,
    compared: found.compared,
    sampled: found.compared < found.chunks,
    results: rank(kept, { minScore: args.minScore, limit: args.limit }).map((d) => {
      const info = infos.get(d.source);
      return {
        source: d.source,
        ...(info === undefined ? {} : documentFields(info)),
        score: d.score,
        forward: d.forward,
        backward: d.backward,
        chunks: d.chunks,
        sampled: d.sampled,
        best: { value: d.best.value, chunk: d.best.chunk.id, location: d.best.chunk.location, source_chunk: d.best.sourceChunk.id, source_location: d.best.sourceChunk.location },
      };
    }),
  };
};

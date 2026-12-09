import type { EmbeddingModel, ModelInfo } from "./ports.js";
import { fail } from "../domain/errors.js";

/** A model as a collection records it: its id and the revision its endpoint serves. */
export const modelId = (info: ModelInfo): string => (info.revision === undefined ? info.model : `${info.model}@${info.revision}`);

/** How long `health` waits for a local endpoint that is only a fallback before it reports it as down. */
export const LOCAL_ENDPOINT_TIMEOUT_MS = 5_000;

/** How long an endpoint's answer to "which model do you serve" is trusted before it is asked again. */
const TRUST_MS = 3_600_000;

/**
 * A model with a local endpoint whose identity and dimension are configured,
 * so that describing it, finding a collection's model and health never wait
 * for the endpoint: a server whose endpoint is down or still loading its
 * weights answers everything that Workers AI can answer.
 *
 * The endpoint is asked what it serves only when it is used (an embedding of a
 * question or a chunk, the equivalence probe), and refused when it serves
 * another model than the configuration says, or makes vectors of another
 * length: what it would embed could not be searched with the index. A
 * successful check is trusted for an hour; a failed one is repeated by the next
 * use. A caller's `signal` reaches the endpoint, so it can set a deadline.
 * `localInfo` is the endpoint's own answer, for health.
 */
export const makeConfiguredModel = (options: {
  readonly model: EmbeddingModel;
  readonly identity: string;
  readonly dimension: number;
  readonly now?: () => number;
}): EmbeddingModel => {
  const { model, identity, dimension } = options;
  const now = options.now ?? Date.now;
  let trustedUntil = 0;
  const check = async (signal: AbortSignal | undefined): Promise<void> => {
    if (trustedUntil > now()) return;
    const served = modelId(await model.embedder.info(signal === undefined ? undefined : { signal }));
    if (served !== identity)
      fail({ kind: "mismatch", message: `the ${model.name} embed endpoint serves ${served}, and RAG_EMBED_IDENTITY says ${identity}: its vectors would not be found by the collections built with ${identity}` });
    trustedUntil = now() + TRUST_MS;
  };
  return {
    ...model,
    embedder: {
      info: async () => ({ model: identity, dimension }),
      embed: async (texts, embedOptions) => {
        await check(embedOptions?.signal);
        const vectors = await model.embedder.embed(texts, embedOptions);
        const wrong = vectors.find((v) => v.length !== dimension);
        if (wrong !== undefined) {
          trustedUntil = 0;
          fail({ kind: "mismatch", message: `the ${model.name} embed endpoint makes ${wrong.length}-dimension vectors, and RAG_EMBED_DIMENSION says ${dimension}` });
        }
        return vectors;
      },
    },
    localInfo: (infoOptions) => model.embedder.info(infoOptions),
  };
};

import { aiClients, getConfiguration } from "../config/config";

/**
 * Input role passed to {@link generateEmbedding} for asymmetric retrieval
 * models that distinguish queries from indexed passages via
 * `embeddingConfig.queryPrefix` and `embeddingConfig.documentPrefix`.
 */
export type EmbeddingInputKind = "query" | "document";

/**
 * Embed text using `embeddingConfig.retrievalModel`.
 *
 * Use this for document chunks (`kind: "document"`, as called by
 * `prepareScrape`) and RAG search queries (`kind: "query"`, the default, as
 * called by `searchDbDocs`). When `embeddingConfig.queryPrefix` or
 * `embeddingConfig.documentPrefix` is configured, it is prepended according to
 * `kind`.
 *
 * @param text - Document chunk or search query text.
 * @param kind - `"query"` (default) applies `embeddingConfig.queryPrefix`;
 *   `"document"` applies `embeddingConfig.documentPrefix`.
 * @returns The embedding vector.
 * @throws If the model's width differs from `embeddingConfig.dimensions`.
 */
export async function generateEmbedding(
  text: string,
  kind: EmbeddingInputKind = "query",
): Promise<number[]> {
  const { embeddingConfig } = getConfiguration();

  const prefix =
    kind === "document"
      ? (embeddingConfig.documentPrefix ?? "")
      : (embeddingConfig.queryPrefix ?? "");

  const input = prefix.trim() ? `${prefix}${text}` : text;
  const model = await aiClients("embedding").embeddings.create({
    model: embeddingConfig.retrievalModel,
    input,
  });
  const res = model.data[0].embedding;
  if (res.length !== embeddingConfig.dimensions) {
    throw new Error(
      `The configured dimensions is not equal to what the embedding model returned. Use ${res.length.toString()} in embeddingConfig.dimensions or a different model`,
    );
  }
  return res;
}

/**
 * Embed text using `embeddingConfig.matchingModel`.
 *
 * Use this for semantic caching, saved user messages, and chunk deduplication.
 * Does not apply `queryPrefix` or `documentPrefix`. Do not compare these
 * vectors against `retrievalModel` document chunks.
 *
 * @param text - Text to embed.
 * @returns The embedding vector.
 * @throws If the model's width differs from `embeddingConfig.dimensions`.
 */
export async function generateMatchingEmbedding(
  text: string,
): Promise<number[]> {
  const { embeddingConfig } = getConfiguration();
  const model = await aiClients("embedding").embeddings.create({
    model: embeddingConfig.matchingModel,
    input: text,
  });

  const res = model.data[0].embedding;
  if (res.length !== embeddingConfig.dimensions) {
    throw new Error(
      `The configured dimensions is not equal to what the embedding model returned. Use ${res.length.toString()} in embeddingConfig.dimensions or a different model`,
    );
  }
  return res;
}

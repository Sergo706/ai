import { aiClients, getConfiguration } from "../config/config";

/**
 * Embed text using `embeddingConfig.retrievalModel`.
 *
 * Use this for document chunks and RAG search queries.
 *
 * @param text - Document chunk or search query text.
 * @returns The embedding vector.
 * @throws If the model's width differs from `embeddingConfig.dimensions`.
 */
export async function generateEmbedding(text: string): Promise<number[]> {
  const { embeddingConfig } = getConfiguration();
  const model = await aiClients("embedding").embeddings.create({
    model: embeddingConfig.retrievalModel,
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

/**
 * Embed text using `embeddingConfig.matchingModel`.
 *
 * Use this for semantic caching, saved user messages, and chunk deduplication.
 * Do not compare these vectors against `retrievalModel` document chunks.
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

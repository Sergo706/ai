import { generateEmbedding } from "../rag/embedding";
import { fetchRelevantChunks } from "./getRelevantChunks";

import z from "zod";

/** Validation for {@link searchDbDocs} arguments. */
export const searchParams = z.object({
  query: z
    .string()
    .max(500)
    .describe(
      "Natural-language search query describing the topic or question (max 500 characters).",
    ),
  source: z
    .string()
    .max(64)
    .optional()
    .describe(
      'Optional exact-match filter on where the document came from. Pass the source label recorded when the document was ingested (at most 64 characters), such as "uploaded" for user uploads or "scraped" for crawled pages. Matching is exact and case-insensitive, so an unrecognised value returns no results. Omit this field to search documents from every source. Use list_documents to discover available sources',
    ),
  limit: z.coerce
    .number()
    .describe("Maximum number of matching chunks to return (integer 1–100)."),
  offset: z.coerce
    .number()
    .default(0)
    .describe("Zero-based offset for paginating past top hits (default 0)."),
  similarity: z.coerce
    .number()
    .default(0.3)
    .describe(
      "Minimum cosine similarity threshold between 0 and 1 (default 0.3). Lower it (for example 0.15–0.25) when broadening a search; raise it (for example 0.5–0.7) for stricter matches.",
    ),
});

/** The parsed arguments of {@link searchDbDocs}. */
export type SearchDbParams = z.infer<typeof searchParams>;

/**
 * Search stored documents for chunks near a query.
 *
 * Embeds the query with the retrieval model (applying
 * `embeddingConfig.queryPrefix` when configured), then returns the nearest
 * chunks.
 *
 * @param conf - Query text, optional `source` filter, page size, offset and
 *   minimum similarity.
 * @returns The matching chunks, or `ok: false` with a reason when none matched.
 * @example
 * ```ts
 * const hits = await searchDbDocs({ query: "pricing", limit: 5, offset: 0, similarity: 0.3 });
 * ```
 */
export async function searchDbDocs(conf: SearchDbParams, userId?: string) {
  const { query, limit, offset, similarity, source } = conf;
  const embedding = await generateEmbedding(query, "query");

  const res = await fetchRelevantChunks(
    embedding,
    limit,
    offset,
    similarity,
    userId,
    source?.toLowerCase().trim(),
  );
  if (res.length === 0) {
    return {
      ok: false,
      date: new Date().toISOString(),
      reason: "No available chunks found",
    };
  }
  return res;
}

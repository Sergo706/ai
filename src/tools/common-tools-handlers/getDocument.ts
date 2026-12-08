import { getConfiguration } from "../../config/config";
import { readToolDocument } from "../../models/toolContent";
import type { ToolHandler } from "../../types/ToolExecutionTypes";
import { toolError } from "../execution";
import { documentParams } from "./schemas";

/** Tuning for {@link getDocument}. */
export interface GetDocumentOptions {
  /**
   * Characters per token used by every truncation in this tool.
   *
   * @default 4
   */
  charsPerToken?: number;
  /**
   * Whole-document ceiling, in tokens.
   *
   * @default 3000
   */
  maxDocTokens?: number;
  /**
   * Per-chunk ceiling, in tokens. Chunks are produced before this cap exists.
   *
   * @default 1000
   */
  chunkTokenCap?: number;
  /**
   * Chunks returned by one read. The tool schema allows at most 10.
   *
   * @default 10
   */
  maxChunksPerRead?: number;
  /**
   * Include the document's stored JSON metadata in the tool result.
   *
   * @default false
   */
  returnDocumentMeta?: boolean;
}

/**
 * Read one indexed document, in chunks, for the model.
 *
 * Scoped to `userId`, so a call can never read another user's document.
 *
 * @param userId - Owner whose documents may be read.
 * @param options - Token and chunk limits.
 * @returns A handler that takes the document id and a chunk range.
 */
export function getDocument(
  userId: string,
  options: GetDocumentOptions = {},
): ToolHandler {
  const {
    charsPerToken = 4,
    maxDocTokens = 3_000,
    chunkTokenCap = 1_000,
    maxChunksPerRead = 10,
    returnDocumentMeta = false,
  } = options;

  const log = getConfiguration().logger;

  return async (args) => {
    log.debug({ args }, "agent ran tool getDocument");

    const parsed = documentParams.safeParse(args);

    if (!parsed.success)
      return toolError("VALIDATION_ERROR", JSON.stringify(parsed.error.issues));

    const { chunkStart, chunkEnd } = parsed.data;

    if (
      (chunkStart === undefined) !== (chunkEnd === undefined) ||
      (chunkStart !== undefined &&
        chunkEnd !== undefined &&
        (chunkEnd < chunkStart || chunkEnd - chunkStart >= maxChunksPerRead))
    ) {
      return toolError(
        "VALIDATION_ERROR",
        `Supply both inclusive chunk indexes, selecting at most ${String(maxChunksPerRead)} chunks.`,
      );
    }

    try {
      const res = await readToolDocument(
        userId,
        parsed.data,
        charsPerToken,
        maxDocTokens,
        chunkTokenCap,
        maxChunksPerRead,
        returnDocumentMeta,
      );

      if (!res)
        return toolError("NOT_FOUND", "Document not found or access denied.");

      return res;
    } catch (err) {
      log.error({ err }, "Unable to retrieve document.");
      return toolError("DOCUMENT_FAILED", "Unable to retrieve document.");
    }
  };
}

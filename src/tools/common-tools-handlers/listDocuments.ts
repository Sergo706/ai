import { getConfiguration } from "../../config/config";
import {
  listToolDocuments,
  type ListToolDocumentsOptions,
} from "../../models/toolContent";
import type { ToolHandler } from "../../types/ToolExecutionTypes";
import { toolError } from "../execution";
import { listDocumentsParams } from "./schemas";

/** Tuning for {@link listDocuments}. */
export type ListDocumentsOptions = ListToolDocumentsOptions;

/**
 * List stored documents owned by `userId` with lightweight metadata and
 * bounded text previews.
 *
 * Scoped to `userId`, so a call can never see another user's documents.
 *
 * @param userId - Owner whose documents may be listed.
 * @param options - Page size and preview limits.
 * @returns A handler accepting optional `limit` and `offset` pagination args.
 */
export function listDocuments(
  userId: string,
  options: ListDocumentsOptions = {},
): ToolHandler {
  const log = getConfiguration().logger;

  return async (args) => {
    log.debug({ args }, "agent ran tool listDocuments");

    const parsed = listDocumentsParams.safeParse(args);
    if (!parsed.success) {
      return toolError("VALIDATION_ERROR", JSON.stringify(parsed.error.issues));
    }

    const maxLimit = options.maxLimit ?? 100;
    if (parsed.data.limit !== undefined && parsed.data.limit > maxLimit) {
      return toolError(
        "VALIDATION_ERROR",
        `limit must be at most ${String(maxLimit)}.`,
      );
    }

    try {
      return await listToolDocuments(userId, parsed.data, options);
    } catch (err) {
      log.error({ err }, "Unable to list documents.");
      return toolError("LIST_DOCUMENTS_FAILED", "Unable to list documents.");
    }
  };
}

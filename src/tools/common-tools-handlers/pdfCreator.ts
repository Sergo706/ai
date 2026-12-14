import { cacheGet, cacheSet, getConfiguration } from "../../config/config";
import { ToolHandler } from "../../types/ToolExecutionTypes";
import { toolError } from "../execution";
import { pdfCreatorParams } from "./schemas";
import { generateB64Hash } from "../../utils/hash";
import { createPdf } from "../../utils/pdfManipulation";
import type {
  CreatePdfResult,
  PdfLayoutWarning,
} from "../../utils/pdfManipulation/types";
import { fileKey } from "../../utils/generatedFile";
import { envInt } from "@riavzon/utils/server";

const AGENT_GENERATED_FILE_TTL = envInt("AGENT_GENERATED_FILE_TTL", 86_400, {
  min: 0,
});

/** Human-readable page count for the tool message. */
function pageCountLabel(pageCount: number | undefined): string {
  if (pageCount === undefined) return "";
  return ` ${String(pageCount)} page${pageCount === 1 ? "" : "s"}.`;
}

/**
 * Render markdown into a downloadable PDF.
 *
 * The file is cached in the configured store (Redis or the in-memory fallback),
 * keyed by its params hash, so a repeated call returns the same link.
 *
 * @returns A handler that takes the PDF options and returns a URL to the file.
 */
export function pdfCreator(downloadPath = "/api/files"): ToolHandler {
  const config = getConfiguration();
  const log = config.logger;
  const basePath = downloadPath.replace(/\/+$/, "");

  return async (args) => {
    log.debug({ args }, "agent ran tool pdfCreator");

    const parse = pdfCreatorParams.safeParse(args);
    if (!parse.success) {
      return toolError("VALIDATION_ERROR", JSON.stringify(parse.error.issues));
    }

    try {
      const fileId = generateB64Hash(JSON.stringify(parse.data));
      const cacheKey = fileKey(fileId);

      const existingRaw = await cacheGet<string>(cacheKey);
      if (existingRaw) {
        try {
          const existing = JSON.parse(existingRaw) as {
            base64Data: string;
            filename: string;
            sizeBytes?: number;
            warnings?: PdfLayoutWarning[];
            pageCount?: number;
          };
          const warnings = existing.warnings ?? [];
          const downloadUrl = `${basePath}/${fileId}`;
          const pageLabel = pageCountLabel(existing.pageCount);

          return {
            success: true,
            message:
              warnings.length > 0
                ? `PDF created with layout warnings. See \`warnings\` and fix the layout before sharing it.${pageLabel} Download: ${downloadUrl}`
                : `PDF created successfully.${pageLabel} Download: ${downloadUrl}`,
            filename: existing.filename,
            downloadUrl,
            pageCount: existing.pageCount,
            sizeBytes:
              existing.sizeBytes ??
              Buffer.byteLength(existing.base64Data, "base64"),
            warnings,
          };
        } catch {
          log.warn({ cacheKey }, "Discarding corrupted PDF cache entry.");
        }
      }

      const result: CreatePdfResult = await createPdf(parse.data);
      const filename = result.filename ?? "document.pdf";
      const downloadUrl = `${basePath}/${fileId}`;
      const pageLabel = pageCountLabel(result.pageCount);

      await cacheSet(
        cacheKey,
        JSON.stringify({
          base64Data: result.base64Data,
          mimeType: result.mimeType,
          filename: filename,
          sizeBytes: result.buffer.length,
          warnings: result.warnings,
          pageCount: result.pageCount,
        }),
        AGENT_GENERATED_FILE_TTL * 1000,
      );

      return {
        success: true,
        message:
          result.warnings.length > 0
            ? `PDF created with layout warnings. See \`warnings\` and fix the layout before sharing it.${pageLabel} Download: ${downloadUrl}`
            : `PDF created successfully.${pageLabel} Download: ${downloadUrl}`,
        filename,
        downloadUrl,
        pageCount: result.pageCount,
        sizeBytes: result.buffer.length,
        warnings: result.warnings,
      };
    } catch (err) {
      log.error({ err }, "Failed to create PDF.");
      return toolError(
        "PDF_CREATION_FAILED",
        err instanceof Error ? err.message : "Unable to create PDF document.",
      );
    }
  };
}

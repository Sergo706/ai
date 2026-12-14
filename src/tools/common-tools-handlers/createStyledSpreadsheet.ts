import { envInt } from "@riavzon/utils/server";
import { ToolHandler } from "../../types/ToolExecutionTypes";
import { spreadsheetCreatorParams } from "./schemas";
import { toolError } from "../execution";
import { cacheGet, cacheSet, getConfiguration } from "../../config/config";
import { generateB64Hash } from "../../utils/hash";
import { fileKey } from "../../utils/generatedFile";
import { SpreadsheetOptions } from "../../utils/types/SpreadsheetsManipulation";
import { generateStyledSpreadsheet as generateSpreadsheet } from "../../utils/spreadsheetsManipulation";

/** Cache lifetime in seconds for a generated spreadsheet, keyed by its params hash. */
const AGENT_GENERATED_FILE_TTL = envInt("AGENT_GENERATED_FILE_TTL", 86_400, {
  min: 0,
});

/**
 * Render a styled spreadsheet (CSV or XLSX) and cache the result.
 *
 * The file is cached in the configured store (Redis or the in-memory fallback),
 * keyed by its params hash, so a repeated call returns the same link.
 *
 * @returns A handler that takes the sheet options and returns a URL to the file.
 */
export function createStyledSpreadsheet(
  downloadPath = "/api/files",
): ToolHandler {
  const config = getConfiguration();
  const log = config.logger;
  const basePath = downloadPath.replace(/\/+$/, "");

  return async (args) => {
    log.debug({ args }, "agent ran tool createStyledSpreadsheet");

    const parse = spreadsheetCreatorParams.safeParse(args);
    if (!parse.success) {
      return toolError("VALIDATION_ERROR", JSON.stringify(parse.error.issues));
    }

    try {
      const fileId = generateB64Hash(
        `spreadsheet:${JSON.stringify(parse.data)}`,
      );
      const cacheKey = fileKey(fileId);
      const existingRaw = await cacheGet<string>(cacheKey);
      if (existingRaw) {
        try {
          const existing = JSON.parse(existingRaw) as {
            base64Data: string;
            filename: string;
            sizeBytes?: number;
          };
          log.debug({ fileId }, "Spreadsheet cache HIT");
          const downloadUrl = `${basePath}/${fileId}`;
          return {
            success: true,
            message: `Spreadsheet created successfully. Download: ${downloadUrl}`,
            filename: existing.filename,
            downloadUrl,
            sizeBytes:
              existing.sizeBytes ??
              Buffer.byteLength(existing.base64Data, "base64"),
          };
        } catch {
          log.warn(
            { cacheKey },
            "Discarding corrupted spreadsheet cache entry.",
          );
        }
      }

      const { data, options } = parse.data;
      const result = await generateSpreadsheet(
        data,
        options as SpreadsheetOptions,
      );

      const filename =
        result.filename ??
        (result.format === "csv" ? "data.csv" : "spreadsheet.xlsx");
      const downloadUrl = `${basePath}/${fileId}`;

      await cacheSet(
        cacheKey,
        JSON.stringify({
          base64Data: result.base64Data,
          mimeType: result.mimeType,
          filename,
          sizeBytes: result.buffer.length,
        }),
        AGENT_GENERATED_FILE_TTL * 1000,
      );

      return {
        success: true,
        message: `Spreadsheet created successfully. Download: ${downloadUrl}`,
        filename,
        downloadUrl,
        sizeBytes: result.buffer.length,
      };
    } catch (err) {
      log.error({ err }, "Failed to create spreadsheet.");
      return toolError(
        "SPREADSHEET_CREATION_FAILED",
        err instanceof Error ? err.message : "Unable to create spreadsheet.",
      );
    }
  };
}

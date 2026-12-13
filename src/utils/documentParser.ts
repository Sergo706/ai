import type { File } from "node:buffer";
import { readPdf } from "./pdfManipulation";
import {
  readCsvToMarkdown,
  readXlsxToMarkdown,
} from "./spreadsheetsManipulation";

/** Limits applied to one turn's attached files. */
export interface ParseFileLimits {
  /**
   * Maximum files per turn.
   *
   * @default 3
   */
  maxFiles?: number;
  /**
   * Maximum size of one file, in bytes.
   *
   * @default 10485760 (10 MB)
   */
  maxBytes?: number;
  /**
   * Accepted mime types, on top of any `text/*` type.
   *
   * @default PDF, CSV and XLSX
   */
  mimeTypes?: readonly string[];
  /**
   * Pages read from a PDF before the text is truncated.
   *
   * @default 5
   */
  maxPdfPages?: number;
}

const DEFAULT_MIME_TYPES: readonly string[] = [
  "application/pdf",
  "text/csv",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
];

/** One document or text file extracted by {@link parseDocuments}. */
export interface ParsedDocument {
  /** Original filename. */
  fileName: string;
  /** MIME type the file was read as. */
  fileType: string;
  /** Extracted text (or a Markdown table for CSV/XLSX). */
  content: string;
}

/**
 * Read documents and text files into their extracted content.
 *
 * PDFs, CSVs and XLSX are converted to text; any `text/*` file is read as-is.
 * Only the extracted text is kept, never the file.
 *
 * @param files - The files to read, or `undefined` for none.
 * @param limits - Size, count, type, and PDF page limits.
 * @returns One entry per file, in input order. Empty when no files are given.
 * @throws If a file exceeds the count, size, or mime-type limit.
 */
export async function parseDocuments(
  files: File[] | undefined,
  limits: ParseFileLimits = {},
): Promise<ParsedDocument[]> {
  if (!files || files.length === 0) return [];

  const maxFiles = limits.maxFiles ?? 3;
  if (files.length > maxFiles) {
    throw new Error(`At most ${String(maxFiles)} files can be attached`);
  }

  const maxBytes = limits.maxBytes ?? 10 * 1024 * 1024;
  const mimeTypes = limits.mimeTypes ?? DEFAULT_MIME_TYPES;
  const maxPdfPages = limits.maxPdfPages ?? 5;

  const parsed: ParsedDocument[] = [];

  for (const file of files) {
    if (file.size > maxBytes) {
      throw new Error(
        `"${file.name}" is larger than ${String(maxBytes)} bytes`,
      );
    }

    const accepted =
      file.type.startsWith("text/") ||
      mimeTypes.some((mime) => file.type === mime || file.type.includes(mime));
    if (!accepted) {
      throw new Error(`"${file.name}" has an unsupported type: ${file.type}`);
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    let content: string;

    if (file.type === "application/pdf") {
      content = await readPdf({
        maxPages: maxPdfPages,
        fileBuffer: buffer,
        includeMetadata: true,
      });
    } else if (file.type === "text/csv") {
      content = await readCsvToMarkdown(buffer);
    } else if (file.type.includes("spreadsheetml")) {
      content = await readXlsxToMarkdown(buffer);
    } else {
      content = await file.text();
    }

    parsed.push({ fileName: file.name, fileType: file.type, content });
  }

  return parsed;
}

import { chunkProcess } from "@riavzon/utils";
import { getConfiguration, getDb } from "../config/config";
import { toJson, toVec } from "../db/utils";
import { prepareScrape, type PrepareScrapeOptions } from "../rag/prepareScrape";
import type { PreparedChunk, PreparedScrape } from "../types/PrepareScrape";
import { generateHash } from "../utils/hash";
import { readPdf } from "../utils/pdfManipulation";
import {
  readCsvToMarkdown,
  readXlsxToMarkdown,
} from "../utils/spreadsheetsManipulation";
import type { ReadPdfParams } from "../utils/types/PdfManipulation";

/** What an upload run did. */
export interface Results {
  /** Filenames stored successfully. */
  ingested: string[];
  /** Inserted `documents.id` values, aligned with `ingested`. */
  documentIds: number[];
  /** Filenames skipped because an identical document already existed. */
  skippedDuplicates: string[];
  /** Filenames skipped because chunking or `filter` produced zero chunks. */
  skippedFiltered: string[];
  /** Filenames that failed; the reason is in the log. */
  errors: string[];
}

/** Already-embedded document ready to persist via {@link savePreparedDocument}. */
export interface SavePreparedDocumentInput<C = unknown, M = unknown> {
  /** Document title stored on `documents.title`. */
  title: string;
  /** Where the document came from, stored on `documents.source`. */
  source?: string | null;
  /** Arbitrary JSON attached to the document, stored on `documents.partial_meta_data`. */
  partial_meta_data?: M | null;
  /** Full document body stored on `documents.raw_content`. */
  fullContent: string;
  /** Embedded chunks to store on `document_chunks`. */
  chunks: readonly PreparedChunk<C>[];
}

/** Tuning for {@link savePreparedDocument}. */
export interface SavePreparedDocumentOptions {
  /** Chunks per insert statement. Defaults to 100. */
  batchSize?: number;
  /**
   * Pre-computed content hash. When omitted, hashes `fullContent` (scoped by
   * `userId` when provided).
   */
  contentHash?: string;
}

/** Outcome of {@link savePreparedDocument}. */
export type SavePreparedDocumentResult =
  | {
      /** Inserted `documents.id`. */
      documentId: number;
      /** Document and chunks were persisted. */
      status: "ingested";
      /** Number of chunks persisted. */
      chunkCount: number;
    }
  | {
      /** `null` because the document was not inserted. */
      documentId: null;
      /** Skipped because an identical `content_hash` already exists for the owner. */
      status: "duplicate";
      /** Zero chunks persisted. */
      chunkCount: 0;
    }
  | {
      /** `null` because the document was not inserted. */
      documentId: null;
      /** Skipped because `chunks` was empty. */
      status: "empty";
      /** Zero chunks persisted. */
      chunkCount: 0;
    };

/** One file to ingest: a browser `File`, or raw text/bytes with a name. */
export type UploadSource<T = unknown, M = unknown> =
  | File
  | {
      name: string;
      data: string | Uint8Array | Buffer;
      /** Where the document came from, stored on `documents.source`. */
      source?: string | null;
      /** Arbitrary JSON attached to the document, stored on `documents.partial_meta_data`. */
      partial_meta_data?: M | null;
      /**
       * Per-source payload handed to `prepare.formatter` and `prepare.chunkMeta`.
       * Overrides `options.jsonData` for this item.
       */
      jsonData?: T;
    };

/** A form submission, or an explicit list of sources. */
export type UploadSources<T = unknown, M = unknown> =
  FormData | readonly UploadSource<T, M>[];

function hashDocumentContent(content: string, userId?: string): string {
  return userId !== undefined
    ? generateHash(`${userId.length.toString()}:${userId}:${content}`)
    : generateHash(content);
}

function isAllowedExtension(
  filename: string,
  extensions: readonly string[] | "*" | null,
): boolean {
  if (extensions === null || extensions === "*") return true;
  const lower = filename.toLowerCase();
  return extensions.some((ext) => lower.endsWith(ext.toLowerCase()));
}

type BinaryKind = "pdf" | "xlsx" | "csv" | "text";

function detectBinaryKind(filename: string, mimeType?: string): BinaryKind {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".xlsx")) return "xlsx";
  if (lower.endsWith(".csv")) return "csv";

  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (mime === "application/pdf") return "pdf";
  if (mime.includes("spreadsheetml")) return "xlsx";
  if (mime === "text/csv") return "csv";

  return "text";
}

function toBuffer(data: Uint8Array | Buffer): Buffer {
  return Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

async function extractBinaryText(
  buffer: Buffer,
  filename: string,
  mimeType: string | undefined,
  pdfOptions: Omit<ReadPdfParams, "fileBuffer"> | undefined,
  warnMissingExceljs: (filename: string) => void,
): Promise<string> {
  const kind = detectBinaryKind(filename, mimeType);
  if (kind === "pdf") {
    return readPdf({ fileBuffer: buffer, ...pdfOptions });
  }
  if (kind === "xlsx") {
    return readXlsxToMarkdown(buffer);
  }
  if (kind === "csv") {
    try {
      return await readCsvToMarkdown(buffer);
    } catch (err) {
      if (
        err instanceof Error &&
        err.message.startsWith('Optional dependency "exceljs"')
      ) {
        warnMissingExceljs(filename);
        return buffer.toString("utf-8");
      }
      throw err;
    }
  }
  return buffer.toString("utf-8");
}

async function readSource<T, M>(
  source: UploadSource<T, M>,
  pdfOptions: Omit<ReadPdfParams, "fileBuffer"> | undefined,
  warnMissingExceljs: (filename: string) => void,
): Promise<{
  filename: string;
  text: string;
  source?: string | null;
  partial_meta_data?: M | null;
  jsonData?: T;
}> {
  if (!("data" in source)) {
    const buffer = Buffer.from(await source.arrayBuffer());
    const text = await extractBinaryText(
      buffer,
      source.name,
      source.type,
      pdfOptions,
      warnMissingExceljs,
    );
    return { filename: source.name, text };
  }
  const { name, data, jsonData, source: origin, partial_meta_data } = source;
  if (typeof data === "string") {
    return {
      filename: name,
      text: data,
      jsonData,
      source: origin,
      partial_meta_data,
    };
  }
  const text = await extractBinaryText(
    toBuffer(data),
    name,
    undefined,
    pdfOptions,
    warnMissingExceljs,
  );
  return { filename: name, text, jsonData, source: origin, partial_meta_data };
}

function listSources<T, M>(
  files: UploadSources<T, M>,
): readonly UploadSource<T, M>[] {
  if (!(files instanceof FormData)) return files;
  const out: UploadSource<T, M>[] = [];
  for (const value of files.values()) {
    if (typeof value !== "string") out.push(value);
  }
  return out;
}

/**
 * Persist an already-embedded document and its chunks in a single transaction.
 *
 * Use this when you have already run {@link prepareScrape} (and optionally
 * `filterAdaptiveChunks`) and want to store the surviving chunks without paying
 * for a second embedding pass. Chunks are stored with dense sequential
 * `chunk_index` values (`0..n-1`) so `readToolDocument` pagination stays
 * contiguous even after filtering removes or reorders chunks.
 *
 * @param input - Title, full body, and already-embedded chunks to store.
 * @param userId - Owner to attribute the document to.
 * @param options - Batch size and optional pre-computed content hash.
 * @returns The inserted document id, status, and stored chunk count.
 * @example
 * ```ts
 * const saved = await savePreparedDocument(
 *   { title: prepared.title, fullContent: prepared.fullContent, chunks: filtered.acceptedChunks },
 *   userId,
 * );
 * ```
 */
export async function savePreparedDocument<C = unknown, M = unknown>(
  input: SavePreparedDocumentInput<C, M>,
  userId?: string,
  options: SavePreparedDocumentOptions = {},
): Promise<SavePreparedDocumentResult> {
  if (input.chunks.length === 0) {
    return { documentId: null, status: "empty", chunkCount: 0 };
  }

  const db = getDb();
  const batchSize = options.batchSize ?? 100;
  const documentHash =
    options.contentHash ?? hashDocumentContent(input.fullContent, userId);

  const existing = await db
    .selectFrom("documents")
    .select("id")
    .where("content_hash", "=", documentHash)
    .limit(1)
    .executeTakeFirst();
  if (existing) {
    return { documentId: null, status: "duplicate", chunkCount: 0 };
  }

  const documentId = await db.transaction().execute(async (tx) => {
    const inserted = await tx
      .insertInto("documents")
      .values({
        title: input.title,
        source: input.source?.toLowerCase().trim() ?? null,
        partial_meta_data: toJson(input.partial_meta_data),
        raw_content: input.fullContent,
        content_hash: documentHash,
        user_id: userId ?? null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await chunkProcess(
      [...input.chunks],
      batchSize,
      async (chunkBatch, startIndex) => {
        await tx
          .insertInto("document_chunks")
          .values(
            chunkBatch.map((chunk, offset) => ({
              document_id: inserted.id,
              chunk_index: startIndex + offset,
              chunk_text: chunk.chunkText,
              embedding: toVec(chunk.embedding),
            })),
          )
          .execute();
      },
    );

    return inserted.id;
  });

  return {
    documentId,
    status: "ingested",
    chunkCount: input.chunks.length,
  };
}

/** Tuning for {@link saveUploadedScrappedFile}. */
export interface SaveUploadedScrappedFileOptions<T = unknown, C = undefined> {
  /** Default payload handed to `prepare.formatter` and `prepare.chunkMeta` when a source omits `jsonData`. */
  jsonData?: T;
  /**
   * Chunking, formatting, per-chunk metadata, and embedding options forwarded
   * to `prepareScrape`.
   */
  prepare?: PrepareScrapeOptions<T, C>;
  /**
   * Optional hook to filter, score, or reorder embedded chunks before they are
   * persisted (for example with `filterAdaptiveChunks`).
   *
   * Returning an empty array skips inserting the document and records its name
   * in `skippedFiltered`.
   */
  filter?: (
    prepared: PreparedScrape<T, C>,
  ) => Promise<readonly PreparedChunk<C>[]> | readonly PreparedChunk<C>[];
  /** Chunks per insert statement. Defaults to 100. */
  batchSize?: number;
  /**
   * Accepted file extensions (matched case-insensitively). Defaults to
   * `[".md", ".txt"]`.
   *
   * Include `".pdf"`, `".xlsx"`, or `".csv"` (or pass `null` / `"*"`) to accept
   * those formats: binary `File`, `Buffer`, and `Uint8Array` inputs are parsed
   * automatically via {@link readPdf}, {@link readXlsxToMarkdown} (requires the
   * optional `exceljs` peer), and {@link readCsvToMarkdown} (falls back to raw
   * UTF-8 text when `exceljs` is not installed). Other formats are decoded as
   * UTF-8 text only. Direct `string` sources always bypass binary parsing and
   * require no optional peers.
   */
  extensions?: readonly string[] | "*" | null;
  /**
   * Options forwarded to {@link readPdf} when ingesting binary `.pdf` sources
   * (`maxPages`, `includeMetadata`). Defaults to all pages with metadata.
   */
  pdf?: Omit<ReadPdfParams, "fileBuffer">;
}

/**
 * Read uploaded or crawled sources, chunk and embed them, optionally filter
 * chunks, and store them as documents.
 *
 * Accepts a `FormData` upload or prepared sources, so an HTTP route can hand
 * over the parsed form while a crawler or ingestion job hands over buffers or
 * strings with per-source `jsonData`.
 *
 * Identical content is detected by owner-scoped SHA-256 hash before embedding,
 * so re-uploading the same text under a different filename is skipped without
 * extra embedding calls. Each file is its own transaction: one failure leaves
 * the others ingested.
 *
 * @param files - A form submission or a list of sources.
 * @param userId - Owner to attribute the documents to.
 * @param options - Chunking, metadata, filtering, batching, and accepted extensions.
 * @returns Which files were ingested (with document IDs), skipped, or failed.
 * @example
 * ```ts
 * const { ingested, documentIds } = await saveUploadedScrappedFile(formData, userId);
 * ```
 */
export async function saveUploadedScrappedFile<
  T = unknown,
  C = undefined,
  M = unknown,
>(
  files: UploadSources<T, M>,
  userId?: string,
  options: SaveUploadedScrappedFileOptions<T, C> = {},
): Promise<Results> {
  const log = getConfiguration().logger;
  const results: Results = {
    ingested: [],
    documentIds: [],
    skippedDuplicates: [],
    skippedFiltered: [],
    errors: [],
  };
  const db = getDb();
  const batchSize = options.batchSize ?? 100;
  const extensions =
    options.extensions === undefined ? [".md", ".txt"] : options.extensions;

  for (const source of listSources(files)) {
    const filename = source.name;
    if (!isAllowedExtension(filename, extensions)) {
      results.errors.push(`Skipped ${filename}: Unsupported file type`);
      continue;
    }

    try {
      const read = await readSource(source, options.pdf, (name) => {
        log.warn(
          { filename: name },
          'Optional peer "exceljs" is not installed; ingesting CSV as raw UTF-8 text',
        );
      });
      const data = read.text;
      const documentHash = hashDocumentContent(data, userId);

      const existing = await db
        .selectFrom("documents")
        .select("id")
        .where("content_hash", "=", documentHash)
        .limit(1)
        .executeTakeFirst();
      if (existing) {
        log.debug({ filename }, "Duplicate skipped");
        results.skippedDuplicates.push(filename);
        continue;
      }

      const jsonData = (
        read.jsonData !== undefined ? read.jsonData : options.jsonData
      ) as T;
      const prepared = await prepareScrape<T, C>(
        filename,
        data,
        jsonData,
        options.prepare,
      );

      const chunks = options.filter
        ? await options.filter(prepared)
        : prepared.chunks;

      const saved = await savePreparedDocument(
        {
          title: prepared.title,
          source: read.source?.toLowerCase().trim() ?? null,
          partial_meta_data: read.partial_meta_data ?? null,
          fullContent: prepared.fullContent,
          chunks,
        },
        userId,
        { batchSize, contentHash: documentHash },
      );

      if (saved.status === "empty") {
        log.debug(
          { filename },
          "Document skipped: zero chunks after filtering",
        );
        results.skippedFiltered.push(filename);
        continue;
      }
      if (saved.status === "duplicate") {
        log.debug({ filename }, "Duplicate skipped");
        results.skippedDuplicates.push(filename);
        continue;
      }

      results.ingested.push(filename);
      results.documentIds.push(saved.documentId);
    } catch (err) {
      log.error({ err }, `Failed to digest file: ${filename}`);
      results.errors.push(`Failed ${filename}`);
    }
  }

  return results;
}

import { chunkProcess } from "@riavzon/utils";
import { getConfiguration, getDb } from "../config/config";
import { toVec } from "../db/utils";
import { prepareScrape, type PrepareScrapeOptions } from "../rag/prepareScrape";
import type { PreparedChunk, PreparedScrape } from "../types/PrepareScrape";
import { generateHash } from "../utils/hash";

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
export interface SavePreparedDocumentInput<C = unknown> {
  /** Document title stored on `documents.title`. */
  title: string;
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
export type UploadSource<T = unknown> =
  | File
  | {
      name: string;
      data: string | Uint8Array | Buffer;
      /**
       * Per-source payload handed to `prepare.formatter` and `prepare.chunkMeta`.
       * Overrides `options.jsonData` for this item.
       */
      jsonData?: T;
    };

/** A form submission, or an explicit list of sources. */
export type UploadSources<T = unknown> = FormData | readonly UploadSource<T>[];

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
  return extensions.some((ext) => filename.endsWith(ext));
}

async function readSource<T>(
  source: UploadSource<T>,
): Promise<{ filename: string; text: string; jsonData?: T }> {
  if (!("data" in source)) {
    return {
      filename: source.name,
      text: Buffer.from(await source.arrayBuffer()).toString("utf-8"),
    };
  }
  const { name, data, jsonData } = source;
  const text =
    typeof data === "string" ? data : Buffer.from(data).toString("utf-8");
  return { filename: name, text, jsonData };
}

function listSources<T>(files: UploadSources<T>): readonly UploadSource<T>[] {
  if (!(files instanceof FormData)) return files;
  const out: UploadSource<T>[] = [];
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
export async function savePreparedDocument<C = unknown>(
  input: SavePreparedDocumentInput<C>,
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
   * Accepted file extensions. Defaults to `[".md", ".txt"]`.
   * Pass `null` or `"*"` to accept any source name (for example crawled page
   * titles or URLs without file extensions).
   */
  extensions?: readonly string[] | "*" | null;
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
export async function saveUploadedScrappedFile<T = unknown, C = undefined>(
  files: UploadSources<T>,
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
      const read = await readSource(source);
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

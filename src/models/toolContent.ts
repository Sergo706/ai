import { sql } from "kysely";
import type z from "zod";
import { getDb } from "../config/config";
import { fromJson } from "../db/utils";
import {
  documentParams,
  listDocumentsParams,
} from "../tools/common-tools-handlers/schemas";
import { envInt } from "@riavzon/utils/server";

function truncateToTokens(
  text: string | null,
  maxTokens: number,
  CHARS_PER_TOKEN = 4,
): { text: string; truncated: boolean } {
  if (!text) return { text: "", truncated: false };

  const limit = maxTokens * CHARS_PER_TOKEN;
  if (text.length <= limit) return { text, truncated: false };

  return { text: text.slice(0, limit).trimEnd(), truncated: true };
}

/**
 * Read one stored document for the model, truncated to a token budget.
 *
 * Filters compose with AND. Pass `userId` to read one owner's document, set
 * `source` to read one source, or pass both to intersect them. Omit both to
 * read any document.
 *
 * @param userId - Owner to filter by. Omit to read across owners; pass
 *   `source` as well to keep an unscoped read bounded.
 * @param args - Which document to read.
 * @param CHARS_PER_TOKEN - Fallback characters-per-token estimate.
 * @default CHARS_PER_TOKEN 4
 * @param MAX_DOC_TOKENS - Whole-document ceiling; anything past it is dropped.
 * @param CHUNK_TOKEN_CAP - Per-chunk ceiling applied before returning text.
 * @param MAX_CHUNKS_PER_READ - Maximum chunks returned in one slice read.
 * @param returnDocumentMeta - When `true`, include the document's
 *   `partial_meta_data` if it has any. @default false
 * @param source - Document source to filter by, e.g. `"scraped"`. Matching is
 *   case-insensitive. Omit to include every source.
 * @returns The document text, its `source`, whether it was truncated, and row
 *   metadata.
 */
export async function readToolDocument<M = unknown>(
  userId: string | undefined,
  args: z.infer<typeof documentParams>,
  CHARS_PER_TOKEN = 4,
  /** Whole-document ceiling, in tokens. */
  MAX_DOC_TOKENS = envInt("DOCUMENT_MAX_TOKENS", 3000),
  /** Per-chunk ceiling; chunks are produced before this cap exists. */
  CHUNK_TOKEN_CAP = envInt("DOCUMENT_CHUNK_TOKENS", 1000),
  /** Chunks returned by one read. The tool schema allows at most 10. */
  MAX_CHUNKS_PER_READ = 10,
  returnDocumentMeta = false,
  source?: string,
) {
  const MAX_INLINE_CHARS = MAX_DOC_TOKENS * CHARS_PER_TOKEN * 2;
  const { documentId, chunkStart, chunkEnd } = args;
  const isChunkedRequest = chunkStart !== undefined;
  const normalizedSource = source?.toLowerCase().trim() ?? undefined;

  let documentQuery = getDb()
    .selectFrom("documents as d")
    .leftJoin("document_chunks as c", "c.document_id", "d.id")
    .select([
      "d.id as id",
      "d.title as title",
      "d.source as source",
      "d.created_at as createdAt",
    ])
    .select(
      returnDocumentMeta
        ? sql<string | null>`d.partial_meta_data`.as("partialMetaData")
        : sql<string | null>`null`.as("partialMetaData"),
    )
    .select(
      isChunkedRequest
        ? sql<string>`''`.as("rawContent")
        : sql<string>`substr(d.raw_content, 1, ${sql.lit(MAX_INLINE_CHARS)})`.as(
            "rawContent",
          ),
    )
    .select(
      sql<
        boolean | number
      >`length(d.raw_content) > ${sql.lit(MAX_INLINE_CHARS)}`.as("isLargeFile"),
    )
    .select(sql<number>`count(c.id)`.as("chunkCount"))
    .where("d.id", "=", documentId);

  if (userId !== undefined) {
    documentQuery = documentQuery.where("d.user_id", "=", userId);
  }
  if (normalizedSource !== undefined) {
    documentQuery = documentQuery.where("d.source", "=", normalizedSource);
  }

  const document = await documentQuery
    .groupBy(
      returnDocumentMeta
        ? [
            "d.id",
            "d.title",
            "d.source",
            "d.created_at",
            "d.partial_meta_data",
            "d.raw_content",
          ]
        : ["d.id", "d.title", "d.source", "d.created_at", "d.raw_content"],
    )
    .executeTakeFirst();

  if (!document) return null;

  const chunkCount = document.chunkCount;

  const meta =
    returnDocumentMeta && document.partialMetaData !== null
      ? fromJson<M>(document.partialMetaData)
      : null;

  const metaFields = meta === null ? {} : { partial_meta_data: meta };

  if (!isChunkedRequest) {
    const { text: safeContent, truncated } = truncateToTokens(
      document.rawContent,
      MAX_DOC_TOKENS,
      CHARS_PER_TOKEN,
    );

    return {
      id: document.id,
      title: truncateToTokens(document.title, 100, CHARS_PER_TOKEN).text,
      source: document.source ?? null,
      ...metaFields,
      content: safeContent,
      truncated: Boolean(document.isLargeFile) || truncated,
      chunkCount,
      nextChunkStart: chunkCount > 0 ? 0 : null,
    };
  }

  if (chunkEnd === undefined) {
    throw new Error("chunkEnd is required when chunkStart is supplied");
  }

  let chunkQuery = getDb()
    .selectFrom("document_chunks as c")
    .innerJoin("documents as d", "d.id", "c.document_id")
    .select(["c.chunk_index as index", "c.chunk_text as content"])
    .where("c.document_id", "=", documentId);

  if (userId !== undefined) {
    chunkQuery = chunkQuery.where("d.user_id", "=", userId);
  }
  if (normalizedSource !== undefined) {
    chunkQuery = chunkQuery.where("d.source", "=", normalizedSource);
  }
  const rawChunks = await chunkQuery
    .where("c.chunk_index", ">=", chunkStart)
    .where("c.chunk_index", "<=", chunkEnd)
    .orderBy("c.chunk_index", "asc")
    .orderBy("c.id", "asc")
    .limit(MAX_CHUNKS_PER_READ)
    .execute();

  const lastIndex = rawChunks.at(-1)?.index ?? null;
  const nextChunkStart =
    lastIndex !== null && lastIndex + 1 < chunkCount ? lastIndex + 1 : null;

  return {
    id: document.id,
    title: truncateToTokens(document.title, 100, CHARS_PER_TOKEN).text,
    source: document.source ?? null,
    ...metaFields,
    chunkCount,
    chunkStart,
    chunkEnd,
    chunks: rawChunks.map((chunk) => {
      const tokenized = truncateToTokens(
        chunk.content,
        CHUNK_TOKEN_CAP,
        CHARS_PER_TOKEN,
      );
      return {
        index: chunk.index,
        content: tokenized.text,
        truncated: tokenized.truncated,
      };
    }),
    nextChunkStart,
  };
}

/** One document summary returned by {@link listToolDocuments}. */
export interface ListedToolDocument<M = unknown> {
  id: number;
  title: string;
  /** Where the document came from, or `null` when it was not recorded. */
  source: string | null;
  /**
   * JSON stored with the document.
   *
   * Present only when `ListToolDocumentsOptions.returnMeta` is `true` and the
   * document actually has meta data.
   */
  partial_meta_data?: M;
  createdAt: string;
  chunkCount: number;
  preview: string;
}

/** Paginated document listing returned by {@link listToolDocuments}. */
export interface ListToolDocumentsResult<M = unknown> {
  documents: ListedToolDocument<M>[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

/** Tuning for {@link listToolDocuments}. */
export interface ListToolDocumentsOptions {
  /** Default page size when the caller omits `limit`. @default 20 */
  defaultLimit?: number;
  /** Maximum page size allowed per call. @default 100 */
  maxLimit?: number;
  /** Maximum characters included in each document's `preview`. @default 200 */
  previewChars?: number;
  /** Fallback characters-per-token estimate for title truncation. @default 4 */
  charsPerToken?: number;
  /**
   * Include each document's `partial_meta_data` when it has one.
   *
   * `source` is always returned. Leaving this `false` skips reading the meta
   * column, so the listing stays cheap.
   *
   * @default false
   */
  returnMeta?: boolean;
  /** Restrict to this source, e.g. `"scraped"`. Omit for every source. */
  source?: string;
}

function formatPreview(
  raw: string,
  maxChars: number,
  truncatedAtDb: boolean,
): string {
  if (maxChars <= 0) return "";

  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length > maxChars) {
    return `${normalized.slice(0, maxChars).trimEnd()}...`;
  }

  if (truncatedAtDb && normalized.length > 0) {
    return `${normalized}...`;
  }
  return normalized;
}

/**
 * List stored documents, newest first, with lightweight metadata and a bounded
 * text preview.
 *
 * Filters compose with AND. Pass `userId` to list one owner's documents, set
 * `options.source` to list one source, or pass both to intersect them. Omit
 * both to list every document.
 *
 * @param userId - Owner to filter by. Omit to list across owners; pass
 *   `options.source` as well to keep an unscoped listing bounded.
 * @param args - Optional pagination (`limit` and `offset`).
 * @param options - Page size, preview ceilings and an optional `source` filter.
 * @returns Paginated document metadata matching the filters.
 */
export async function listToolDocuments<M = unknown>(
  userId: string | undefined,
  args: z.infer<typeof listDocumentsParams> = {},
  options: ListToolDocumentsOptions = {},
): Promise<ListToolDocumentsResult<M>> {
  const maxLimit = Math.max(1, options.maxLimit ?? 100);
  const defaultLimit = Math.min(
    maxLimit,
    Math.max(1, options.defaultLimit ?? 20),
  );

  const limit = Math.min(maxLimit, Math.max(1, args.limit ?? defaultLimit));
  const offset = Math.max(0, args.offset ?? 0);
  const previewChars = Math.max(0, options.previewChars ?? 200);
  const charsPerToken = options.charsPerToken ?? 4;
  const returnMeta = options.returnMeta ?? false;
  const source = options.source?.toLowerCase().trim() ?? undefined;

  let countQuery = getDb()
    .selectFrom("documents")
    .select(sql<number | string>`count(*)`.as("total"));

  if (userId !== undefined)
    countQuery = countQuery.where("user_id", "=", userId);
  if (source !== undefined)
    countQuery = countQuery.where("source", "=", source);

  const countRow = await countQuery.executeTakeFirst();

  // Postgres returns bigint `count(*)` as a string, SQLite as a number.
  const total = Number(countRow?.total ?? 0);
  if (total === 0 || offset >= total) {
    return {
      documents: [],
      total,
      limit,
      offset,
      hasMore: false,
    };
  }

  const previewFetchChars = previewChars > 0 ? previewChars * 2 : 0;
  let rowsQuery = getDb()
    .selectFrom("documents as d")
    .select([
      "d.id as id",
      "d.title as title",
      "d.source as source",
      "d.created_at as createdAt",
    ])
    .select(
      returnMeta
        ? sql<string | null>`d.partial_meta_data`.as("partialMetaData")
        : sql<string | null>`null`.as("partialMetaData"),
    )
    .select(
      previewFetchChars > 0
        ? sql<string>`substr(d.raw_content, 1, ${sql.lit(previewFetchChars)})`.as(
            "previewRaw",
          )
        : sql<string>`''`.as("previewRaw"),
    )
    .select(
      previewFetchChars > 0
        ? sql<
            boolean | number
          >`length(d.raw_content) > ${sql.lit(previewFetchChars)}`.as(
            "hasMoreContent",
          )
        : sql<boolean | number>`0`.as("hasMoreContent"),
    )
    .select(
      sql<
        number | string
      >`(select count(*) from document_chunks c where c.document_id = d.id)`.as(
        "chunkCount",
      ),
    );

  if (userId !== undefined)
    rowsQuery = rowsQuery.where("d.user_id", "=", userId);
  if (source !== undefined)
    rowsQuery = rowsQuery.where("d.source", "=", source);

  const rows = await rowsQuery
    .orderBy("d.created_at", "desc")
    .orderBy("d.id", "desc")
    .limit(limit)
    .offset(offset)
    .execute();

  const documents: ListedToolDocument<M>[] = rows.map((row) => {
    const document: ListedToolDocument<M> = {
      id: row.id,
      title: truncateToTokens(row.title, 100, charsPerToken).text,
      source: row.source ?? null,
      createdAt:
        row.createdAt instanceof Date
          ? row.createdAt.toISOString()
          : row.createdAt,
      chunkCount: Number(row.chunkCount),
      preview: formatPreview(
        row.previewRaw,
        previewChars,
        Boolean(row.hasMoreContent),
      ),
    };

    if (returnMeta) {
      const meta = fromJson<M>(row.partialMetaData);
      if (meta !== null) {
        document.partial_meta_data = meta;
      }
    }

    return document;
  });

  return {
    documents,
    total,
    limit,
    offset,
    hasMore: offset + documents.length < total,
  };
}

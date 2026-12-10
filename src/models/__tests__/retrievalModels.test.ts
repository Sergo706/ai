import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Kysely } from "kysely";
import z from "zod";
import { aiClients, getDb } from "~/config/config.js";
import type { Database } from "~/db/schema.js";
import { fromJson, toVec } from "~/db/utils.js";
import { libLog, libLogger } from "~~/test/test-utils/logger";
import { truncateAll } from "~~/test/test-utils/services";
import {
  embeddingFake,
  embeddingVector,
  installEmbeddingFake,
  offlineClient,
} from "~~/test/test-utils/streamLlm";
import { createPdf } from "~/utils/pdfManipulation.js";
import { generateStyledSpreadsheet } from "~/utils/spreadsheetsManipulation.js";
import { fetchRelevantChunks } from "../getRelevantChunks.js";
import { filterAdaptiveChunks } from "~/rag/filterAdaptiveChunks.js";
import { prepareScrape } from "~/rag/prepareScrape.js";
import {
  savePreparedDocument,
  saveUploadedScrappedFile,
} from "../saveUploadedScrapedFile.js";
import { searchDbDocs, searchParams } from "../searchDbDocs.js";
import { listToolDocuments, readToolDocument } from "../toolContent.js";

/**
 * Retrieval models: vector search, document reading and ingestion.
 *
 * These are the paths where a dialect difference is most likely to hide, because
 * the vector column is a `vector(n)` on postgres and a `blob` on sqlite and the
 * distance operator differs between them. Both branches are exercised by the
 * same suite, so a change that only works on one dialect fails here.
 *
 * The embedding transport is the only fake: `sqlite-vec` and pgvector run for
 * real, which is the whole point of the suite.
 */

const DIMENSIONS = 8;

const models = {
  fetchRelevantChunks,
  searchDbDocs,
  listToolDocuments,
  readToolDocument,
  savePreparedDocument,
  saveUploadedScrappedFile,
};

function axis(index: number): number[] {
  return Array.from({ length: DIMENSIONS }, (_, position) =>
    position === index ? 1 : 0,
  );
}

async function insertDocument(
  db: Kysely<Database>,
  args: {
    title?: string;
    rawContent?: string;
    userId?: string | null;
    hash?: string;
    createdAt?: string;
    source?: string | null;
    meta?: unknown;
    chunks?: { index: number; text: string; embedding?: number[] | null }[];
  } = {},
): Promise<number> {
  const document = await db
    .insertInto("documents")
    .values({
      title: args.title ?? "a document",
      raw_content: args.rawContent ?? "document body",
      content_hash: args.hash ?? `hash-${String(Math.random()).slice(2)}`,
      user_id: args.userId === undefined ? "u-1" : args.userId,
      source: args.source ?? null,
      partial_meta_data:
        args.meta === undefined ? null : JSON.stringify(args.meta),
      ...(args.createdAt === undefined ? {} : { created_at: args.createdAt }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  const chunks = args.chunks ?? [];
  if (chunks.length > 0) {
    await db
      .insertInto("document_chunks")
      .values(
        chunks.map((chunk) => ({
          document_id: document.id,
          chunk_index: chunk.index,
          chunk_text: chunk.text,
          embedding:
            chunk.embedding === undefined || chunk.embedding === null
              ? null
              : toVec(chunk.embedding),
        })),
      )
      .execute();
  }

  return document.id;
}

let db: Kysely<Database>;
let embedding: ReturnType<typeof embeddingFake>;

beforeEach(async () => {
  db = getDb();
  await truncateAll(db, "sqlite");
  embedding = embeddingFake(DIMENSIONS);
  installEmbeddingFake(aiClients("embedding"), embedding);
});

describe("fetchRelevantChunks", () => {
  it("returns the nearest chunk first with a similarity score", async () => {
    const documentId = await insertDocument(db, {
      title: "embeddings",
      chunks: [
        { index: 0, text: "far", embedding: axis(1) },
        { index: 1, text: "nearest", embedding: axis(0) },
      ],
    });

    const results = await models.fetchRelevantChunks(axis(0), 10, 0, 0.1);

    expect(results.length).toBeGreaterThan(0);
    expect(results[0]).toMatchObject({
      chunkText: "nearest",
      documentId,
      title: "embeddings",
      chunkIndex: 1,
    });
    // An exact match is similarity 1 for cosine distance.
    expect(results[0].similarity).toBeCloseTo(1, 5);
  });

  it("returns each chunk's document source", async () => {
    await insertDocument(db, {
      title: "scraped page",
      source: "scraped",
      chunks: [{ index: 0, text: "from a crawl", embedding: axis(0) }],
    });
    await insertDocument(db, {
      title: "uploaded file",
      source: "uploaded",
      chunks: [{ index: 0, text: "from an upload", embedding: axis(0) }],
    });

    const results = await models.fetchRelevantChunks(axis(0), 10, 0, 0.1);

    const sourceByText = new Map(
      results.map((chunk) => [chunk.chunkText, chunk.chunk_source]),
    );
    expect(sourceByText.get("from a crawl")).toBe("scraped");
    expect(sourceByText.get("from an upload")).toBe("uploaded");
  });

  it("reports a null source for a document ingested without one", async () => {
    await insertDocument(db, {
      chunks: [{ index: 0, text: "no source", embedding: axis(0) }],
    });

    const results = await models.fetchRelevantChunks(axis(0), 10, 0, 0.1);

    expect(results[0]?.chunk_source).toBeNull();
  });

  it("narrows results to one source when asked", async () => {
    await insertDocument(db, {
      title: "scraped page",
      source: "scraped",
      chunks: [
        { index: 0, text: "crawled chunk", embedding: axis(0) },
        // A second chunk above the threshold proves the filter keeps every
        // matching chunk of a document, not just the first.
        { index: 1, text: "crawled chunk two", embedding: axis(0) },
      ],
    });
    await insertDocument(db, {
      title: "uploaded file",
      source: "uploaded",
      chunks: [{ index: 0, text: "uploaded chunk", embedding: axis(0) }],
    });

    const scraped = await models.fetchRelevantChunks(
      axis(0),
      10,
      0,
      0.1,
      undefined,
      "scraped",
    );
    expect(scraped.map((chunk) => chunk.chunkText).sort()).toEqual([
      "crawled chunk",
      "crawled chunk two",
    ]);

    const uploaded = await models.fetchRelevantChunks(
      axis(0),
      10,
      0,
      0.1,
      undefined,
      "uploaded",
    );
    expect(uploaded.map((chunk) => chunk.chunkText)).toEqual([
      "uploaded chunk",
    ]);

    // Omitted source searches every source again.
    const everything = await models.fetchRelevantChunks(axis(0), 10, 0, 0.1);
    expect(everything).toHaveLength(3);
  });

  it("combines the source filter with the owner filter", async () => {
    await insertDocument(db, {
      userId: "u-1",
      source: "scraped",
      chunks: [{ index: 0, text: "mine", embedding: axis(0) }],
    });
    await insertDocument(db, {
      userId: "u-2",
      source: "scraped",
      chunks: [{ index: 0, text: "theirs", embedding: axis(0) }],
    });

    const results = await models.fetchRelevantChunks(
      axis(0),
      10,
      0,
      0.1,
      "u-1",
      "scraped",
    );

    expect(results.map((chunk) => chunk.chunkText)).toEqual(["mine"]);
  });

  it("excludes chunks below the similarity threshold", async () => {
    await insertDocument(db, {
      chunks: [
        { index: 0, text: "identical", embedding: axis(0) },
        { index: 1, text: "orthogonal", embedding: axis(1) },
      ],
    });

    const results = await models.fetchRelevantChunks(axis(0), 10, 0, 0.5);

    expect(results.map((chunk) => chunk.chunkText)).toEqual(["identical"]);
  });

  it("skips chunks that were never embedded", async () => {
    await insertDocument(db, {
      chunks: [
        { index: 0, text: "no vector", embedding: null },
        { index: 1, text: "has vector", embedding: axis(0) },
      ],
    });

    const results = await models.fetchRelevantChunks(axis(0), 10, 0, 0.1);

    expect(results.map((chunk) => chunk.chunkText)).toEqual(["has vector"]);
  });

  it("rejects a vector of the wrong width", async () => {
    await expect(
      models.fetchRelevantChunks([1, 0, 0], 10, 0, 0.1),
    ).rejects.toThrow(
      "Expected a non-zero embedding containing 8 finite numbers",
    );
  });

  it("rejects a vector containing a non-finite number", async () => {
    const vector = axis(0);
    vector[3] = Number.NaN;

    await expect(
      models.fetchRelevantChunks(vector, 10, 0, 0.1),
    ).rejects.toThrow(
      "Expected a non-zero embedding containing 8 finite numbers",
    );
  });

  it("rejects an all-zero vector", async () => {
    await expect(
      models.fetchRelevantChunks(axis(99), 10, 0, 0.1),
    ).rejects.toThrow(
      "Expected a non-zero embedding containing 8 finite numbers",
    );
  });

  it("rejects a limit outside 1..100", async () => {
    await expect(models.fetchRelevantChunks(axis(0), 0)).rejects.toThrow(
      "Chunk limit must be an integer between 1 and 100",
    );
    await expect(models.fetchRelevantChunks(axis(0), 101)).rejects.toThrow(
      "Chunk limit must be an integer between 1 and 100",
    );
    await expect(models.fetchRelevantChunks(axis(0), 1.5)).rejects.toThrow(
      "Chunk limit must be an integer between 1 and 100",
    );
  });

  it("honours limit and offset", async () => {
    await insertDocument(db, {
      chunks: [
        { index: 0, text: "first", embedding: axis(0) },
        { index: 1, text: "second", embedding: axis(0) },
        { index: 2, text: "third", embedding: axis(0) },
      ],
    });

    const page = await models.fetchRelevantChunks(axis(0), 1, 1, 0);

    expect(page).toHaveLength(1);
  });

  it("filters chunks by userId when provided and returns all users when omitted", async () => {
    await insertDocument(db, {
      title: "alice doc",
      userId: "alice",
      chunks: [{ index: 0, text: "alice secret", embedding: axis(0) }],
    });
    await insertDocument(db, {
      title: "bob doc",
      userId: "bob",
      chunks: [{ index: 0, text: "bob secret", embedding: axis(0) }],
    });

    const aliceOnly = await models.fetchRelevantChunks(
      axis(0),
      10,
      0,
      0.5,
      "alice",
    );
    expect(aliceOnly.map((c) => c.chunkText)).toEqual(["alice secret"]);

    const bobOnly = await models.fetchRelevantChunks(
      axis(0),
      10,
      0,
      0.5,
      "bob",
    );
    expect(bobOnly.map((c) => c.chunkText)).toEqual(["bob secret"]);

    const everyone = await models.fetchRelevantChunks(axis(0), 10, 0, 0.5);
    expect(everyone.map((c) => c.chunkText).sort()).toEqual([
      "alice secret",
      "bob secret",
    ]);
  });
});

describe("searchDbDocs", () => {
  it("embeds the query and returns the matching chunks", async () => {
    // Store exactly the vector the fake will produce for the query, so the
    // cosine distance is 0 and the hit is not a rounding accident.
    const query = "the answer";
    await insertDocument(db, {
      chunks: [
        {
          index: 0,
          text: "the answer",
          embedding: embeddingVector(query, DIMENSIONS),
        },
      ],
    });

    const results = await models.searchDbDocs({
      query,
      limit: 5,
      offset: 0,
      similarity: 0.5,
    });

    expect(embedding.inputs).toEqual([query]);
    expect(Array.isArray(results)).toBe(true);
    expect((results as { chunkText: string }[])[0].chunkText).toBe(
      "the answer",
    );
    expect((results as { similarity: number }[])[0].similarity).toBeCloseTo(
      1,
      5,
    );
  });

  it("reports a miss rather than an empty array", async () => {
    // A hit needs a stored vector that matches the query embedding, so index
    // nothing and ask for a near-exact match.
    expect(
      await db.selectFrom("document_chunks").selectAll().execute(),
    ).toEqual([]);

    const result = await models.searchDbDocs({
      query: "nothing indexed",
      limit: 5,
      offset: 0,
      similarity: 0.99,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "No available chunks found",
    });
    const date = (result as { date: string }).date;
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(new Date(date).toISOString()).toBe(date);
  });

  it("applies the default offset and similarity from the schema", async () => {
    const parsed = searchParams.parse({ query: "q", limit: "3" });

    expect(parsed).toEqual({
      query: "q",
      limit: 3,
      offset: 0,
      similarity: 0.3,
    });
  });

  it("exposes parameter descriptions and 0.3 default similarity in JSON Schema", () => {
    const schema = z.toJSONSchema(searchParams, { io: "input" }) as {
      properties: Record<string, { description?: string; default?: unknown }>;
    };

    expect(schema.properties.query.description).toMatch(/search query/i);
    expect(schema.properties.limit.description).toMatch(/1–100/);
    expect(schema.properties.offset.description).toMatch(/offset/i);
    expect(schema.properties.offset.default).toBe(0);
    expect(schema.properties.similarity.description).toMatch(
      /cosine similarity/i,
    );
    expect(schema.properties.similarity.default).toBe(0.3);
  });

  it("scopes searchDbDocs results when userId is provided", async () => {
    const query = "tenant specific policy";
    const vec = embeddingVector(query, DIMENSIONS);
    await insertDocument(db, {
      title: "u1",
      userId: "u-1",
      chunks: [{ index: 0, text: "u1 policy", embedding: vec }],
    });
    await insertDocument(db, {
      title: "u2",
      userId: "u-2",
      chunks: [{ index: 0, text: "u2 policy", embedding: vec }],
    });

    const u1Results = await models.searchDbDocs(
      { query, limit: 5, offset: 0, similarity: 0.5 },
      "u-1",
    );
    expect(Array.isArray(u1Results)).toBe(true);
    expect(
      (u1Results as { chunkText: string }[]).map((r) => r.chunkText),
    ).toEqual(["u1 policy"]);

    const u3Miss = await models.searchDbDocs(
      { query, limit: 5, offset: 0, similarity: 0.5 },
      "u-3",
    );
    expect(u3Miss).toMatchObject({
      ok: false,
      reason: "No available chunks found",
    });
  });
});

describe("readToolDocument", () => {
  function readScoped(
    userId: string | undefined,
    documentId: number,
    source?: string,
  ) {
    return models.readToolDocument(
      userId,
      { documentId },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      source,
    );
  }

  it("returns the whole document when no chunk range is asked for", async () => {
    const documentId = await insertDocument(db, {
      title: "a title",
      rawContent: "the body",
      chunks: [{ index: 0, text: "the body", embedding: axis(0) }],
    });

    const result = await models.readToolDocument("u-1", { documentId });

    expect(result).toMatchObject({
      id: documentId,
      title: "a title",
      content: "the body",
      truncated: false,
      chunkCount: 1,
      // Chunks exist, so the caller is told where to start reading them.
      nextChunkStart: 0,
    });
  });

  it("reports null nextChunkStart for a document without chunks", async () => {
    const documentId = await insertDocument(db, { rawContent: "no chunks" });

    const result = await models.readToolDocument("u-1", { documentId });

    expect(result).toMatchObject({ chunkCount: 0, nextChunkStart: null });
  });

  it("refuses a document owned by somebody else", async () => {
    const documentId = await insertDocument(db, {
      userId: "u-2",
      rawContent: "secret",
    });

    expect(await models.readToolDocument("u-1", { documentId })).toBeNull();
  });

  it("refuses a document that does not exist", async () => {
    expect(
      await models.readToolDocument("u-1", { documentId: 4_242 }),
    ).toBeNull();
  });

  it("flags a body past the inline ceiling as truncated", async () => {
    // The default ceiling is MAX_DOC_TOKENS(3000) * 4 chars * 2 = 24000 chars.
    const documentId = await insertDocument(db, {
      rawContent: "y".repeat(30_000),
    });

    const result = await models.readToolDocument("u-1", { documentId });

    expect(result).toMatchObject({ truncated: true /* isLargeFile */ });
    // Two caps apply in sequence: SQL `substr` reads at most
    // MAX_DOC_TOKENS * CHARS_PER_TOKEN * 2 = 24 000 chars, then the truncate
    // pass cuts that to MAX_DOC_TOKENS * CHARS_PER_TOKEN = 12 000.
    expect((result as { content: string }).content).toHaveLength(12_000);
  });

  it("honours a custom token ceiling", async () => {
    const documentId = await insertDocument(db, {
      rawContent: "y".repeat(200),
    });

    // 5 tokens * 4 chars * 2 = 40 chars inline, and 5*4 = 20 after truncation.
    const result = await models.readToolDocument("u-1", { documentId }, 4, 5);

    expect((result as { content: string }).content).toHaveLength(20);
    expect(result).toMatchObject({ truncated: true });
  });

  it("returns the requested chunk range", async () => {
    const documentId = await insertDocument(db, {
      chunks: [
        { index: 0, text: "chunk zero", embedding: axis(0) },
        { index: 1, text: "chunk one", embedding: axis(0) },
        { index: 2, text: "chunk two", embedding: axis(0) },
      ],
    });

    const result = await models.readToolDocument("u-1", {
      documentId,
      chunkStart: 0,
      chunkEnd: 1,
    });

    expect(result).toMatchObject({
      chunkCount: 3,
      chunkStart: 0,
      chunkEnd: 1,
      nextChunkStart: 2,
    });
    expect(
      (result as { chunks: { content: string }[] }).chunks.map(
        (c) => c.content,
      ),
    ).toEqual(["chunk zero", "chunk one"]);
  });

  it("reports no nextChunkStart once the last chunk was read", async () => {
    const documentId = await insertDocument(db, {
      chunks: [{ index: 0, text: "only", embedding: axis(0) }],
    });

    const result = await models.readToolDocument("u-1", {
      documentId,
      chunkStart: 0,
      chunkEnd: 0,
    });

    expect(result).toMatchObject({ nextChunkStart: null });
  });

  it("caps the chunks returned by one read", async () => {
    const documentId = await insertDocument(db, {
      chunks: Array.from({ length: 15 }, (_, index) => ({
        index,
        text: `chunk ${String(index)}`,
        embedding: axis(0),
      })),
    });

    const result = await models.readToolDocument("u-1", {
      documentId,
      chunkStart: 0,
      chunkEnd: 14,
    });

    // The tool schema promises at most 10 chunks per read.
    expect((result as { chunks: unknown[] }).chunks).toHaveLength(10);
    expect(result).toMatchObject({ nextChunkStart: 10 });
  });

  it("truncates a single oversized chunk", async () => {
    const documentId = await insertDocument(db, {
      chunks: [{ index: 0, text: "z".repeat(9_000), embedding: axis(0) }],
    });

    const result = await models.readToolDocument(
      "u-1",
      { documentId, chunkStart: 0, chunkEnd: 0 },
      4,
      3_000,
      100,
    );

    const [chunk] = (
      result as { chunks: { content: string; truncated: boolean }[] }
    ).chunks;
    expect(chunk.truncated).toBe(true);
    expect(chunk.content).toHaveLength(400);
  });

  it("returns the document source and only includes metadata when asked", async () => {
    const documentId = await insertDocument(db, {
      title: "crawled",
      source: "scraped",
      meta: { url: "https://docs.acme.test/pricing" },
      chunks: [{ index: 0, text: "body", embedding: axis(0) }],
    });

    const withoutMeta = (await models.readToolDocument("u-1", {
      documentId,
    })) as { source: string | null; partial_meta_data?: unknown };

    expect(withoutMeta.source).toBe("scraped");
    expect(withoutMeta).not.toHaveProperty("partial_meta_data");

    const withMeta = (await models.readToolDocument(
      "u-1",
      { documentId },
      4,
      3_000,
      1_000,
      10,
      true,
    )) as { source: string | null; partial_meta_data?: unknown };

    expect(withMeta.source).toBe("scraped");
    expect(withMeta.partial_meta_data).toEqual({
      url: "https://docs.acme.test/pricing",
    });

    // The chunked branch returns the same fields as the inline one.
    const chunked = (await models.readToolDocument(
      "u-1",
      { documentId, chunkStart: 0, chunkEnd: 0 },
      4,
      3_000,
      1_000,
      10,
      true,
    )) as { source: string | null; partial_meta_data?: unknown };

    expect(chunked.source).toBe("scraped");
    expect(chunked.partial_meta_data).toEqual({
      url: "https://docs.acme.test/pricing",
    });
  });

  it("omits metadata for a document that has none even when asked", async () => {
    const documentId = await insertDocument(db, { rawContent: "plain" });

    const result = (await models.readToolDocument(
      "u-1",
      { documentId },
      4,
      3_000,
      1_000,
      10,
      true,
    )) as { source: string | null; partial_meta_data?: unknown };

    expect(result.source).toBeNull();
    expect(result).not.toHaveProperty("partial_meta_data");
  });

  it("requires chunkEnd when chunkStart is supplied", async () => {
    const documentId = await insertDocument(db, { rawContent: "body" });

    await expect(
      models.readToolDocument("u-1", { documentId, chunkStart: 0 }),
    ).rejects.toThrow("chunkEnd is required when chunkStart is supplied");
  });

  it("truncates an over-long title to the 100-token ceiling", async () => {
    const documentId = await insertDocument(db, { title: "t".repeat(500) });

    const result = await models.readToolDocument("u-1", { documentId });

    expect((result as { title: string }).title).toHaveLength(400);
  });

  it("reads a document across owners when no user id is given", async () => {
    const documentId = await insertDocument(db, {
      userId: "u-2",
      rawContent: "shared material",
    });

    const result = await readScoped(undefined, documentId);

    expect(result).toMatchObject({
      id: documentId,
      content: "shared material",
    });
  });

  it("restricts an unscoped read to the requested source", async () => {
    const scrapedId = await insertDocument(db, {
      userId: "u-2",
      source: "scraped",
      rawContent: "crawled page",
    });
    const uploadedId = await insertDocument(db, {
      userId: "u-2",
      source: "uploaded",
      rawContent: "private upload",
    });

    const scraped = await readScoped(undefined, scrapedId, "scraped");
    const uploaded = await readScoped(undefined, uploadedId, "scraped");

    expect(scraped).toMatchObject({
      id: scrapedId,
      content: "crawled page",
      source: "scraped",
    });
    expect(uploaded).toBeNull();
  });

  it("combines the owner and source filters", async () => {
    const mineId = await insertDocument(db, {
      userId: "u-1",
      source: "scraped",
      rawContent: "mine",
    });
    const theirsId = await insertDocument(db, {
      userId: "u-2",
      source: "scraped",
      rawContent: "theirs",
    });

    expect(await readScoped("u-1", mineId, "scraped")).toMatchObject({
      id: mineId,
      content: "mine",
    });
    expect(await readScoped("u-1", theirsId, "scraped")).toBeNull();
  });

  it("matches the source filter case-insensitively", async () => {
    const documentId = await insertDocument(db, {
      userId: "u-2",
      source: "scraped",
    });

    expect(await readScoped(undefined, documentId, "  SCRAPED ")).toMatchObject(
      {
        id: documentId,
        source: "scraped",
      },
    );
  });
});

describe("listToolDocuments", () => {
  it("lists every owner's documents when no user id is given", async () => {
    const alice = await insertDocument(db, { title: "Alice", userId: "u-1" });
    const bob = await insertDocument(db, { title: "Bob", userId: "u-2" });

    const page = await models.listToolDocuments(undefined);

    expect(page.total).toBe(2);
    expect(page.documents.map((doc) => doc.id).sort((a, b) => a - b)).toEqual(
      [alice, bob].sort((a, b) => a - b),
    );
  });

  it("filters an unscoped listing to one source", async () => {
    const aliceScraped = await insertDocument(db, {
      userId: "u-1",
      source: "scraped",
    });
    const bobScraped = await insertDocument(db, {
      userId: "u-2",
      source: "scraped",
    });
    await insertDocument(db, { userId: "u-1", source: "uploaded" });

    const page = await models.listToolDocuments(
      undefined,
      {},
      { source: "scraped" },
    );

    expect(page.total).toBe(2);
    expect(page.documents.map((doc) => doc.id).sort((a, b) => a - b)).toEqual(
      [aliceScraped, bobScraped].sort((a, b) => a - b),
    );
    expect(page.documents.map((doc) => doc.source)).toEqual([
      "scraped",
      "scraped",
    ]);
  });

  it("combines the owner and source filters", async () => {
    const mine = await insertDocument(db, { userId: "u-1", source: "scraped" });
    await insertDocument(db, { userId: "u-1", source: "uploaded" });
    await insertDocument(db, { userId: "u-2", source: "scraped" });

    const page = await models.listToolDocuments(
      "u-1",
      {},
      { source: "scraped" },
    );

    expect(page.total).toBe(1);
    expect(page.documents.map((doc) => doc.id)).toEqual([mine]);
  });

  it("matches the source filter case-insensitively", async () => {
    const documentId = await insertDocument(db, {
      userId: "u-1",
      source: "scraped",
    });

    const page = await models.listToolDocuments(
      undefined,
      {},
      { source: " Scraped " },
    );

    expect(page.documents.map((doc) => doc.id)).toEqual([documentId]);
  });
});

describe("saveUploadedScrappedFile", () => {
  it("ingests a plain text file as a document plus chunks", async () => {
    const results = await models.saveUploadedScrappedFile(
      [{ name: "notes.md", data: "# Heading\n\nSome body text." }],
      "u-1",
    );

    const document = await db
      .selectFrom("documents")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(results).toEqual({
      ingested: ["notes.md"],
      documentIds: [document.id],
      skippedDuplicates: [],
      skippedFiltered: [],
      errors: [],
    });
    expect(document.title).toBe("notes.md");
    expect(document.user_id).toBe("u-1");

    const chunks = await db.selectFrom("document_chunks").selectAll().execute();
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0].document_id).toBe(document.id);
  });

  it("stores the source and metadata it is given", async () => {
    const prepared = await prepareScrape(
      "Crawled page",
      "body text",
      { url: "https://docs.acme.test/pricing" },
      { maxTokens: 100, overlapTokens: 0 },
    );

    const saved = await models.savePreparedDocument(
      {
        title: prepared.title,
        source: "scraped",
        partial_meta_data: { url: "https://docs.acme.test/pricing" },
        fullContent: prepared.fullContent,
        chunks: prepared.chunks,
      },
      "u-1",
    );

    expect(saved.status).toBe("ingested");

    const stored = await db
      .selectFrom("documents")
      .select(["source", "partial_meta_data"])
      .executeTakeFirstOrThrow();

    expect(stored.source).toBe("scraped");
    expect(fromJson(stored.partial_meta_data ?? "null")).toEqual({
      url: "https://docs.acme.test/pricing",
    });
  });

  it("defaults the source and metadata to null when they are omitted", async () => {
    const prepared = await prepareScrape(
      "Plain",
      "body text",
      {},
      { maxTokens: 100, overlapTokens: 0 },
    );

    await models.savePreparedDocument(
      {
        title: prepared.title,
        fullContent: prepared.fullContent,
        chunks: prepared.chunks,
      },
      "u-1",
    );

    const stored = await db
      .selectFrom("documents")
      .select(["source", "partial_meta_data"])
      .executeTakeFirstOrThrow();

    expect(stored.source).toBeNull();
    expect(stored.partial_meta_data).toBeNull();
  });

  it("keeps the source and metadata from each uploaded source", async () => {
    const results = await models.saveUploadedScrappedFile(
      [
        {
          name: "crawl.md",
          data: "crawled body",
          source: "scraped",
          partial_meta_data: { url: "https://docs.acme.test/pricing" },
        },
        { name: "upload.md", data: "uploaded body", source: "uploaded" },
      ],
      "u-1",
    );

    expect(results.ingested).toEqual(["crawl.md", "upload.md"]);

    const stored = await db
      .selectFrom("documents")
      .select(["title", "source", "partial_meta_data"])
      .orderBy("id", "asc")
      .execute();

    expect(stored[0]).toMatchObject({ title: "crawl.md", source: "scraped" });
    expect(fromJson(stored[0]?.partial_meta_data ?? null)).toEqual({
      url: "https://docs.acme.test/pricing",
    });
    expect(stored[1]).toMatchObject({ title: "upload.md", source: "uploaded" });
    expect(stored[1]?.partial_meta_data).toBeNull();
  });

  it("skips a duplicate body even under a different filename", async () => {
    const body = "identical content";
    const first = await models.saveUploadedScrappedFile(
      [{ name: "one.md", data: body }],
      "u-1",
    );
    const second = await models.saveUploadedScrappedFile(
      [{ name: "two.md", data: body }],
      "u-1",
    );

    expect(first.ingested).toEqual(["one.md"]);
    expect(first.documentIds).toHaveLength(1);
    expect(second).toEqual({
      ingested: [],
      documentIds: [],
      skippedDuplicates: ["two.md"],
      skippedFiltered: [],
      errors: [],
    });
    expect(await db.selectFrom("documents").selectAll().execute()).toHaveLength(
      1,
    );
  });

  it("reports an unsupported extension without touching the database", async () => {
    const results = await models.saveUploadedScrappedFile(
      [{ name: "script.exe", data: "binary" }],
      "u-1",
    );

    expect(results.errors).toEqual([
      "Skipped script.exe: Unsupported file type",
    ]);
    expect(await db.selectFrom("documents").selectAll().execute()).toEqual([]);
  });

  it("honours a custom extension list", async () => {
    const results = await models.saveUploadedScrappedFile(
      [{ name: "data.csv", data: "a,b\n1,2" }],
      "u-1",
      { extensions: [".csv"] },
    );

    expect(results.ingested).toEqual(["data.csv"]);
  });

  it("keeps going when one file fails", async () => {
    const results = await models.saveUploadedScrappedFile(
      [
        // A formatter that throws makes this file fail on its own.
        {
          name: "boom.md",
          data: "content",
        },
        { name: "fine.md", data: "other content" },
      ],
      "u-1",
      {
        prepare: {
          formatter: (_title: string, raw: string) => {
            if (raw === "content") throw new Error("formatter exploded");
            return raw;
          },
        },
      },
    );

    expect(results.errors).toEqual(["Failed boom.md"]);
    expect(results.ingested).toEqual(["fine.md"]);
  });

  it("accepts a Buffer source and an omitted user id", async () => {
    const results = await models.saveUploadedScrappedFile(
      [{ name: "buffer.txt", data: Buffer.from("from a buffer", "utf-8") }],
      undefined,
    );

    expect(results.ingested).toEqual(["buffer.txt"]);
    const document = await db
      .selectFrom("documents")
      .select("user_id")
      .executeTakeFirstOrThrow();
    expect(document.user_id).toBeNull();
  });

  it("accepts a Uint8Array source", async () => {
    const results = await models.saveUploadedScrappedFile(
      [
        {
          name: "bytes.txt",
          data: new Uint8Array(Buffer.from("raw bytes", "utf-8")),
        },
      ],
      "u-1",
    );

    expect(results.ingested).toEqual(["bytes.txt"]);
  });

  it("reads files out of a FormData upload", async () => {
    const form = new FormData();
    form.append("file", new Blob(["from a form"]), "form.txt");

    const results = await models.saveUploadedScrappedFile(form, "u-1");

    expect(results.ingested).toEqual(["form.txt"]);
  });

  it("ignores string entries in a FormData", async () => {
    const form = new FormData();
    form.append("caption", "a plain field");
    form.append("file", new Blob(["real file"]), "real.txt");

    const results = await models.saveUploadedScrappedFile(form, "u-1");

    expect(results.ingested).toEqual(["real.txt"]);
  });

  it("applies a custom batched insert size", async () => {
    const results = await models.saveUploadedScrappedFile(
      [{ name: "batched.md", data: "x".repeat(50_000) }],
      "u-1",
      { batchSize: 2, prepare: { maxTokens: 100, overlapTokens: 10 } },
    );

    expect(results.ingested).toEqual(["batched.md"]);
    const chunks = await db.selectFrom("document_chunks").selectAll().execute();
    expect(chunks.length).toBeGreaterThan(2);
  });

  it("stores the embedding for every chunk", async () => {
    await models.saveUploadedScrappedFile(
      [{ name: "embedded.md", data: "some text to embed" }],
      "u-1",
    );

    const chunks = await db.selectFrom("document_chunks").selectAll().execute();
    for (const chunk of chunks) {
      expect(chunk.embedding).not.toBeNull();
    }
  });

  it("records chunk metadata from the prepare formatter", async () => {
    await models.saveUploadedScrappedFile(
      [{ name: "formatted.md", data: "raw body" }],
      "u-1",
      {
        jsonData: { source: "https://example.com" },
        prepare: {
          formatter: (title: string, raw: string, json: { source: string }) =>
            `${title} from ${json.source}: ${raw}`,
        },
      },
    );

    const document = await db
      .selectFrom("documents")
      .select("raw_content")
      .executeTakeFirstOrThrow();
    expect(document.raw_content).toBe(
      "formatted.md from https://example.com: raw body",
    );
  });

  it("isolates deduplication hashes per tenant userId", async () => {
    const body = "shared policy markdown";
    const first = await models.saveUploadedScrappedFile(
      [{ name: "policy.md", data: body }],
      "u-1",
    );
    const second = await models.saveUploadedScrappedFile(
      [{ name: "policy.md", data: body }],
      "u-2",
    );
    const repeat = await models.saveUploadedScrappedFile(
      [{ name: "copy.md", data: body }],
      "u-1",
    );

    expect(first.ingested).toEqual(["policy.md"]);
    expect(second.ingested).toEqual(["policy.md"]);
    expect(first.documentIds[0]).not.toBe(second.documentIds[0]);
    expect(repeat.skippedDuplicates).toEqual(["copy.md"]);
    expect(await db.selectFrom("documents").selectAll().execute()).toHaveLength(
      2,
    );
  });

  it("supports extensions: null and '*' for extensionless titles and rejects all on []", async () => {
    const withNull = await models.saveUploadedScrappedFile(
      [{ name: "Pricing — Acme", data: "tier details" }],
      "u-1",
      { extensions: null },
    );
    const withWildcard = await models.saveUploadedScrappedFile(
      [{ name: "https://acme.test/faq", data: "faq details" }],
      "u-1",
      { extensions: "*" },
    );
    const withEmpty = await models.saveUploadedScrappedFile(
      [{ name: "blocked.md", data: "never ingested" }],
      "u-1",
      { extensions: [] },
    );

    expect(withNull.ingested).toEqual(["Pricing — Acme"]);
    expect(withNull.documentIds).toHaveLength(1);
    expect(withWildcard.ingested).toEqual(["https://acme.test/faq"]);
    expect(withWildcard.documentIds).toHaveLength(1);
    expect(withEmpty.ingested).toEqual([]);
    expect(withEmpty.errors).toEqual([
      "Skipped blocked.md: Unsupported file type",
    ]);
  });

  it("forwards per-source jsonData into prepare.formatter and prepare.chunkMeta with fallback to options.jsonData", async () => {
    const observed: {
      title: string;
      url: string;
      chunkIndex: number;
    }[] = [];

    const results = await models.saveUploadedScrappedFile(
      [
        {
          name: "Page One",
          data: "body one",
          jsonData: { url: "https://a.test/one" },
        },
        {
          name: "Page Two",
          data: "body two",
        },
      ],
      "u-1",
      {
        extensions: null,
        jsonData: { url: "https://fallback.test" },
        prepare: {
          formatter: (title, raw, json) => `[${json.url}] ${title}: ${raw}`,
          chunkMeta: (_text, chunkIndex, json) => ({
            url: json.url,
            chunkIndex,
          }),
        },
        filter: (prepared) => {
          for (const chunk of prepared.chunks) {
            observed.push({
              title: prepared.title,
              url: chunk.customFields?.url ?? "",
              chunkIndex: chunk.customFields?.chunkIndex ?? -1,
            });
          }
          return prepared.chunks;
        },
      },
    );

    expect(results.ingested).toEqual(["Page One", "Page Two"]);
    expect(results.documentIds).toHaveLength(2);
    expect(observed).toEqual([
      { title: "Page One", url: "https://a.test/one", chunkIndex: 0 },
      { title: "Page Two", url: "https://fallback.test", chunkIndex: 0 },
    ]);

    const docs = await db
      .selectFrom("documents")
      .select(["title", "raw_content"])
      .orderBy("id", "asc")
      .execute();
    expect(docs).toEqual([
      {
        title: "Page One",
        raw_content: "[https://a.test/one] Page One: body one",
      },
      {
        title: "Page Two",
        raw_content: "[https://fallback.test] Page Two: body two",
      },
    ]);
  });

  it("skips persisting documents when filter returns empty or body is blank", async () => {
    const results = await models.saveUploadedScrappedFile(
      [
        { name: "dropped.md", data: "irrelevant content" },
        { name: "blank.md", data: "   \n\t  " },
        { name: "kept.md", data: "useful content" },
      ],
      "u-1",
      {
        filter: (prepared) =>
          prepared.title === "dropped.md" ? [] : prepared.chunks,
      },
    );

    const docs = await db
      .selectFrom("documents")
      .select(["id", "title"])
      .execute();
    expect(docs).toHaveLength(1);
    expect(docs[0].title).toBe("kept.md");
    expect(results).toEqual({
      ingested: ["kept.md"],
      documentIds: [docs[0].id],
      skippedDuplicates: [],
      skippedFiltered: ["dropped.md", "blank.md"],
      errors: [],
    });
  });

  it("re-indexes filtered and reordered chunks densely so readToolDocument pagination stays contiguous", async () => {
    const body = [
      "alpha block zero",
      "bravo block one",
      "charlie block two",
      "delta block three",
    ].join("\n\n");

    const results = await models.saveUploadedScrappedFile(
      [{ name: "reordered.md", data: body }],
      "u-1",
      {
        batchSize: 1,
        prepare: { maxTokens: 5, overlapTokens: 0 },
        filter: (prepared) => {
          expect(prepared.chunks.length).toBeGreaterThanOrEqual(4);
          return [prepared.chunks[3], prepared.chunks[1]];
        },
      },
    );

    const documentId = results.documentIds[0];
    const stored = await db
      .selectFrom("document_chunks")
      .select(["chunk_index", "chunk_text"])
      .where("document_id", "=", documentId)
      .orderBy("chunk_index", "asc")
      .execute();

    expect(stored.map((row) => row.chunk_index)).toEqual([0, 1]);
    expect(stored.map((row) => row.chunk_text)).toEqual([
      "delta block three",
      "bravo block one",
    ]);

    const firstPage = await models.readToolDocument("u-1", {
      documentId,
      chunkStart: 0,
      chunkEnd: 0,
    });
    expect(firstPage).toMatchObject({
      chunkCount: 2,
      nextChunkStart: 1,
      chunks: [{ index: 0, content: "delta block three" }],
    });

    const secondPage = await models.readToolDocument("u-1", {
      documentId,
      chunkStart: 1,
      chunkEnd: 1,
    });
    expect(secondPage).toMatchObject({
      chunkCount: 2,
      nextChunkStart: null,
      chunks: [{ index: 1, content: "bravo block one" }],
    });
  });

  it("wires prepare.chunkMeta into filterAdaptiveChunks with cross-page deduplication and authority bypass", async () => {
    const query = "pricing enterprise plan";
    const queryVector = embeddingVector(query, DIMENSIONS);
    const sharedClaim = query;
    const accumulatedMatchingVectors: number[][] = [];

    const results = await models.saveUploadedScrappedFile(
      [
        {
          name: "Blog Summary",
          data: sharedClaim,
          jsonData: {
            url: "https://blog.acme.test/post",
            authoritative: false,
          },
        },
        {
          name: "Duplicate Mirror",
          data: `${sharedClaim}\n`,
          jsonData: {
            url: "https://mirror.acme.test/copy",
            authoritative: false,
          },
        },
        {
          name: "Official Docs",
          data: `${sharedClaim}  `,
          jsonData: {
            url: "https://docs.acme.test/pricing",
            authoritative: true,
          },
        },
      ],
      "u-1",
      {
        extensions: null,
        prepare: {
          chunkMeta: (_text, index, json) => ({
            url: json.url,
            authoritative: json.authoritative,
            chunkIndex: index,
          }),
        },
        filter: async (prepared) => {
          const filtered = await filterAdaptiveChunks(
            queryVector,
            prepared.chunks,
            accumulatedMatchingVectors,
            {
              candidateLimit: 10,
              minCoverage: 0.9,
              duplicateThreshold: 0.95,
              embeddingConcurrency: 4,
              byPassAuthorityDedupe: (chunk) =>
                chunk.customFields?.authoritative === true,
            },
          );
          accumulatedMatchingVectors.push(...filtered.newMatchingVectors);
          return filtered.acceptedChunks;
        },
      },
    );

    expect(results.ingested).toEqual(["Blog Summary", "Official Docs"]);
    expect(results.documentIds).toHaveLength(2);
    expect(results.skippedFiltered).toEqual(["Duplicate Mirror"]);
    expect(results.skippedDuplicates).toEqual([]);
    expect(results.errors).toEqual([]);
    expect(accumulatedMatchingVectors).toHaveLength(2);

    const persisted = await db
      .selectFrom("documents")
      .select(["id", "title"])
      .orderBy("id", "asc")
      .execute();
    expect(persisted.map((d) => d.title)).toEqual([
      "Blog Summary",
      "Official Docs",
    ]);
    expect(persisted.map((d) => d.id)).toEqual(results.documentIds);
  });

  it("handles concurrent duplicate insertion and filter errors per file", async () => {
    const results = await models.saveUploadedScrappedFile(
      [
        { name: "raced.md", data: "concurrent body" },
        { name: "exploding.md", data: "throws in filter" },
        { name: "ok.md", data: "succeeds after error" },
      ],
      "u-1",
      {
        filter: async (prepared) => {
          if (prepared.title === "raced.md") {
            // Simulate a concurrent writer persisting the same document before
            // savePreparedDocument runs.
            await models.savePreparedDocument(
              {
                title: "already there",
                fullContent: prepared.fullContent,
                chunks: prepared.chunks,
              },
              "u-1",
            );
            return prepared.chunks;
          }
          if (prepared.title === "exploding.md") {
            throw new Error("filter boom");
          }
          return prepared.chunks;
        },
      },
    );

    expect(results.ingested).toEqual(["ok.md"]);
    expect(results.documentIds).toHaveLength(1);
    expect(results.skippedDuplicates).toEqual(["raced.md"]);
    expect(results.errors).toEqual(["Failed exploding.md"]);
  });

  it("extracts text from binary PDF uploads (FormData, Buffer, Uint8Array), matches extensions case-insensitively, deduplicates, and forwards options.pdf", async () => {
    const pdf = await createPdf({
      metadata: { title: "Security Tradeoffs", author: "SecOps" },
      pages: [
        {
          action: "add",
          dimensions: [595, 842],
          items: [
            {
              type: "text",
              x: 40,
              y: 780,
              text: "Page one mitigation details.",
              size: 14,
            },
          ],
        },
        {
          action: "add",
          dimensions: [595, 842],
          items: [
            {
              type: "text",
              x: 40,
              y: 780,
              text: "Page two secret appendix.",
              size: 14,
            },
          ],
        },
      ],
    });

    // Reject .pdf under default [".md", ".txt"] extensions.
    const rejected = await models.saveUploadedScrappedFile(
      [{ name: "REPORT.PDF", data: pdf.buffer }],
      "u-1",
    );
    expect(rejected).toEqual({
      ingested: [],
      documentIds: [],
      skippedDuplicates: [],
      skippedFiltered: [],
      errors: ["Skipped REPORT.PDF: Unsupported file type"],
    });

    // Ingest via FormData with uppercase extension matched case-insensitively.
    const form = new FormData();
    form.append(
      "files",
      new File([new Uint8Array(pdf.buffer)], "REPORT.PDF", {
        type: "application/pdf",
      }),
    );
    const first = await models.saveUploadedScrappedFile(form, "u-1", {
      extensions: [".md", ".txt", ".pdf"],
    });
    expect(first.ingested).toEqual(["REPORT.PDF"]);
    expect(first.documentIds).toHaveLength(1);
    expect(first.errors).toEqual([]);

    const [storedFull] = await db
      .selectFrom("documents")
      .select(["title", "raw_content"])
      .where("id", "=", first.documentIds[0])
      .execute();
    expect(storedFull.title).toBe("REPORT.PDF");
    expect(storedFull.raw_content).toContain("Title: Security Tradeoffs");
    expect(storedFull.raw_content).toContain("Page one mitigation details.");
    expect(storedFull.raw_content).toContain("Page two secret appendix.");

    // Same PDF bytes passed as a sliced Uint8Array (non-zero byteOffset) dedupe
    // against the already-ingested extracted text.
    const padded = new Uint8Array(pdf.buffer.length + 10);
    padded.set(pdf.buffer, 4);
    const view = padded.subarray(4, 4 + pdf.buffer.length);
    const dup = await models.saveUploadedScrappedFile(
      [{ name: "copy.pdf", data: view }],
      "u-1",
      { extensions: [".pdf"] },
    );
    expect(dup.skippedDuplicates).toEqual(["copy.pdf"]);
    expect(dup.ingested).toEqual([]);

    // Forwarding options.pdf limits extracted pages and omits the metadata block.
    const limited = await models.saveUploadedScrappedFile(
      [{ name: "first-page.pdf", data: pdf.buffer }],
      "u-1",
      {
        extensions: [".pdf"],
        pdf: { maxPages: 1, includeMetadata: false },
      },
    );
    expect(limited.ingested).toEqual(["first-page.pdf"]);
    const [storedLimited] = await db
      .selectFrom("documents")
      .select(["raw_content"])
      .where("id", "=", limited.documentIds[0])
      .execute();
    expect(storedLimited.raw_content).toContain("Page one mitigation details.");
    expect(storedLimited.raw_content).not.toContain(
      "Page two secret appendix.",
    );
    expect(storedLimited.raw_content).not.toContain(
      "Title: Security Tradeoffs",
    );
  });

  it("extracts Markdown tables from binary XLSX and CSV uploads, including extensionless MIME fallback with extensions: '*'", async () => {
    const xlsx = await generateStyledSpreadsheet(
      [
        { region: "US-East", revenue: 142000 },
        { region: "EU-West", revenue: 98500 },
      ],
      { sheetName: "Q3", format: "xlsx" },
    );
    const csvBuffer = Buffer.from(
      "service,status\nauth,healthy\nbilling,degraded\n",
      "utf-8",
    );
    const pdf = await createPdf({
      pages: [
        {
          action: "add",
          dimensions: [595, 842],
          items: [
            {
              type: "text",
              x: 40,
              y: 780,
              text: "Extensionless PDF body",
              size: 12,
            },
          ],
        },
      ],
    });

    const form = new FormData();
    form.append(
      "files",
      new File([new Uint8Array(xlsx.buffer)], "Sales.XLSX", {
        type: xlsx.mimeType,
      }),
    );
    form.append(
      "files",
      new File([new Uint8Array(csvBuffer)], "services.csv", {
        type: "text/csv; charset=utf-8",
      }),
    );
    form.append(
      "files",
      new File([new Uint8Array(pdf.buffer)], "blob-pdf", {
        type: "application/pdf",
      }),
    );
    form.append(
      "files",
      new File([new Uint8Array(xlsx.buffer)], "blob-xlsx", {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    );
    form.append(
      "files",
      new File([new Uint8Array(csvBuffer)], "blob-csv", {
        type: "text/csv; charset=utf-8",
      }),
    );
    form.append(
      "files",
      new File(
        [new Uint8Array(Buffer.from("plain text note", "utf-8"))],
        "blob-note",
        {
          type: "text/plain",
        },
      ),
    );

    const results = await models.saveUploadedScrappedFile(form, "u-1", {
      extensions: "*",
    });

    // blob-xlsx and blob-csv produce identical Markdown to Sales.XLSX / services.csv,
    // so they deduplicate cleanly on the extracted Markdown.
    expect(results.ingested).toEqual([
      "Sales.XLSX",
      "services.csv",
      "blob-pdf",
      "blob-note",
    ]);
    expect(results.skippedDuplicates).toEqual(["blob-xlsx", "blob-csv"]);
    expect(results.errors).toEqual([]);

    const rows = await db
      .selectFrom("documents")
      .select(["title", "raw_content"])
      .orderBy("id", "asc")
      .execute();

    expect(rows[0].title).toBe("Sales.XLSX");
    expect(rows[0].raw_content).toContain("| REGION | REVENUE |");
    expect(rows[0].raw_content).toContain("| US-East | 142000 |");
    expect(rows[0].raw_content).toContain("| EU-West | 98500 |");

    expect(rows[1].title).toBe("services.csv");
    expect(rows[1].raw_content).toBe(
      "| service | status |\n| --- | --- |\n| auth | healthy |\n| billing | degraded |\n",
    );

    expect(rows[2].title).toBe("blob-pdf");
    expect(rows[2].raw_content).toContain("Extensionless PDF body");

    expect(rows[3]).toEqual({
      title: "blob-note",
      raw_content: "plain text note",
    });
  });

  it("bypasses binary parsers for direct string sources even with extensions: '*' and binary filenames", async () => {
    // Passing non-PDF / non-ZIP strings under .pdf/.xlsx/.csv names proves
    // string sources bypass binary parsers without mocking: real readPdf /
    // readXlsxToMarkdown would throw on plain strings and readCsvToMarkdown
    // would rewrite CSV into a Markdown table.
    const results = await models.saveUploadedScrappedFile(
      [
        { name: "already-extracted.pdf", data: "# Pre-extracted PDF text" },
        { name: "already-table.xlsx", data: "| A |\n| --- |\n| 1 |" },
        { name: "plain.csv", data: "a,b\n1,2" },
      ],
      "u-1",
      { extensions: "*" },
    );

    expect(results.ingested).toEqual([
      "already-extracted.pdf",
      "already-table.xlsx",
      "plain.csv",
    ]);
    expect(results.errors).toEqual([]);

    const rows = await db
      .selectFrom("documents")
      .select(["title", "raw_content"])
      .orderBy("id", "asc")
      .execute();
    expect(rows).toEqual([
      {
        title: "already-extracted.pdf",
        raw_content: "# Pre-extracted PDF text",
      },
      { title: "already-table.xlsx", raw_content: "| A |\n| --- |\n| 1 |" },
      { title: "plain.csv", raw_content: "a,b\n1,2" },
    ]);
  });

  it("reports per-file errors for corrupt binary PDF/XLSX/CSV inputs without aborting healthy files", async () => {
    const results = await models.saveUploadedScrappedFile(
      [
        { name: "corrupt.pdf", data: Buffer.from("not a valid pdf", "utf-8") },
        { name: "corrupt.xlsx", data: Buffer.from("not a valid zip", "utf-8") },
        {
          name: "corrupt.csv",
          data: Buffer.from('a,b\n"unterminated', "utf-8"),
        },
        { name: "healthy.md", data: "clean markdown" },
      ],
      "u-1",
      { extensions: [".pdf", ".xlsx", ".csv", ".md"] },
    );

    expect(results.ingested).toEqual(["healthy.md"]);
    expect(results.errors).toEqual([
      "Failed corrupt.pdf",
      "Failed corrupt.xlsx",
      "Failed corrupt.csv",
    ]);
  });

  it("falls back to UTF-8 for binary CSV and fails XLSX cleanly when optional peer exceljs is not installed", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ai-no-exceljs-"));
    vi.resetModules();
    vi.doMock("exceljs", () => {
      throw new Error("Cannot find package 'exceljs'");
    });

    let isolatedDb: Kysely<Database> | undefined;
    try {
      const freshConfig = await import("~/config/config.js");
      const freshIngestion = await import("../saveUploadedScrapedFile.js");

      await freshConfig.configuration({
        db: join(tempDir, "no-exceljs.db"),
        redis: "memory",
        openAiConfig: offlineClient(),
        embeddingConfig: {
          client: offlineClient(),
          dimensions: DIMENSIONS,
          matchingModel: "test-matching",
          retrievalModel: "test-retrieval",
        },
        logger: libLogger,
      });
      installEmbeddingFake(
        freshConfig.aiClients("embedding"),
        embeddingFake(DIMENSIONS),
      );
      isolatedDb = freshConfig.getDb();

      const results = await freshIngestion.saveUploadedScrappedFile(
        [
          {
            name: "fallback.csv",
            data: Buffer.from("col1,col2\nv1,v2", "utf-8"),
          },
          {
            name: "missing-peer.xlsx",
            data: Buffer.from("PK\x03\x04", "binary"),
          },
        ],
        "u-1",
        { extensions: [".csv", ".xlsx"] },
      );

      expect(results).toEqual({
        ingested: ["fallback.csv"],
        documentIds: [expect.any(Number)],
        skippedDuplicates: [],
        skippedFiltered: [],
        errors: ["Failed missing-peer.xlsx"],
      });

      const stored = await isolatedDb
        .selectFrom("documents")
        .select(["title", "raw_content"])
        .execute();
      expect(stored).toEqual([
        { title: "fallback.csv", raw_content: "col1,col2\nv1,v2" },
      ]);

      expect(libLog.warn).toHaveBeenCalledWith(
        { filename: "fallback.csv" },
        'Optional peer "exceljs" is not installed; ingesting CSV as raw UTF-8 text',
      );
      expect(libLog.error).toHaveBeenCalledWith(
        expect.objectContaining({
          err: expect.objectContaining({
            message:
              'Optional dependency "exceljs" is required for the spreadsheet tools. Install it with: npm install exceljs',
          }),
        }),
        "Failed to digest file: missing-peer.xlsx",
      );
    } finally {
      await isolatedDb?.destroy();
      rmSync(tempDir, { recursive: true, force: true });
      vi.doUnmock("exceljs");
      vi.resetModules();
    }
  });
});

describe("savePreparedDocument", () => {
  it("persists already-embedded chunks without re-embedding and densely re-indexes across batches", async () => {
    const prepared = await prepareScrape(
      "Prepared Guide",
      "part one\n\npart two\n\npart three",
      { url: "https://docs.acme.test" },
      { maxTokens: 4, overlapTokens: 0 },
    );
    const embeddingCallsAfterPrepare = embedding.inputs.length;
    expect(prepared.chunks.length).toBeGreaterThanOrEqual(3);

    const selected = [prepared.chunks[2], prepared.chunks[0]];
    const saved = await models.savePreparedDocument(
      {
        title: prepared.title,
        fullContent: prepared.fullContent,
        chunks: selected,
      },
      "u-1",
      { batchSize: 1 },
    );

    const storedDoc = await db
      .selectFrom("documents")
      .select(["id", "title", "user_id"])
      .executeTakeFirstOrThrow();
    expect(saved).toEqual({
      status: "ingested",
      documentId: storedDoc.id,
      chunkCount: 2,
    });
    expect(storedDoc.title).toBe("Prepared Guide");
    expect(storedDoc.user_id).toBe("u-1");
    // No extra embedding requests were made during persistence.
    expect(embedding.inputs.length).toBe(embeddingCallsAfterPrepare);

    const storedChunks = await db
      .selectFrom("document_chunks")
      .select(["chunk_index", "chunk_text"])
      .where("document_id", "=", saved.documentId)
      .orderBy("chunk_index", "asc")
      .execute();
    expect(storedChunks).toEqual([
      { chunk_index: 0, chunk_text: selected[0].chunkText },
      { chunk_index: 1, chunk_text: selected[1].chunkText },
    ]);
  });

  it("returns empty without touching the database when chunks is empty", async () => {
    const saved = await models.savePreparedDocument(
      { title: "Empty", fullContent: "ignored", chunks: [] },
      "u-1",
    );

    expect(saved).toEqual({
      documentId: null,
      status: "empty",
      chunkCount: 0,
    });
    expect(await db.selectFrom("documents").selectAll().execute()).toEqual([]);
  });

  it("deduplicates by owner-scoped fullContent hash and supports custom contentHash or omitted userId", async () => {
    const chunk = { chunkIndex: 0, chunkText: "hello", embedding: axis(0) };

    const first = await models.savePreparedDocument(
      { title: "Doc A", fullContent: "same text", chunks: [chunk] },
      "u-1",
    );
    const dupSameUser = await models.savePreparedDocument(
      { title: "Doc B", fullContent: "same text", chunks: [chunk] },
      "u-1",
    );
    const otherUser = await models.savePreparedDocument(
      { title: "Doc C", fullContent: "same text", chunks: [chunk] },
      "u-2",
    );
    const unscoped = await models.savePreparedDocument({
      title: "Public Doc",
      fullContent: "same text",
      chunks: [chunk],
    });
    const customHashDup = await models.savePreparedDocument(
      { title: "Custom Hash 1", fullContent: "unique body 1", chunks: [chunk] },
      "u-1",
      { contentHash: "explicit-hash" },
    );
    const customHashSecond = await models.savePreparedDocument(
      { title: "Custom Hash 2", fullContent: "unique body 2", chunks: [chunk] },
      "u-1",
      { contentHash: "explicit-hash" },
    );

    expect(first.status).toBe("ingested");
    expect(dupSameUser).toEqual({
      documentId: null,
      status: "duplicate",
      chunkCount: 0,
    });
    expect(otherUser.status).toBe("ingested");
    expect(unscoped.status).toBe("ingested");
    expect(customHashDup.status).toBe("ingested");
    expect(customHashSecond).toEqual({
      documentId: null,
      status: "duplicate",
      chunkCount: 0,
    });
    expect(await db.selectFrom("documents").selectAll().execute()).toHaveLength(
      4,
    );
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import type { Kysely } from "kysely";
import { aiClients, getDb } from "~/config/config.js";
import type { Database } from "~/db/schema.js";
import { toJson, toVec } from "~/db/utils.js";
import { calculator } from "~/tools/common-tools-handlers/calculator.js";
import { getDocument } from "~/tools/common-tools-handlers/getDocument.js";
import { listDocuments } from "~/tools/common-tools-handlers/listDocuments.js";
import { searchDb } from "~/tools/common-tools-handlers/searchDb.js";
import type { ToolExecutionContext } from "~/types/ToolExecutionTypes.js";
import {
  DEFAULT_CHECKPOINT_VERSION,
  checkpoint,
  parseCheckpoint,
  restore,
} from "~/runs/checkpoint/index.js";
import { calculateCosineSimilarity } from "~/utils/vectorMath.js";
import { loadConfig } from "~~/test/test-utils/config";
import { truncateAll } from "~~/test/test-utils/services";
import { libLogger } from "~~/test/test-utils/logger";
import {
  embeddingFake,
  embeddingVector,
  installEmbeddingFake,
} from "~~/test/test-utils/streamLlm";
import { parseToolError } from "~~/test/test-utils/tools";

/**
 * Small pure helpers plus the three document-oriented tool handlers.
 *
 * The handlers are exercised end to end against the real database rather than
 * against a stub of `readToolDocument`, because the interesting part is the
 * error mapping: a missing document, an out-of-range chunk window and a
 * validation failure all have to come back as distinct tool errors rather than
 * as thrown exceptions the agent loop would swallow.
 */

const DIMENSIONS = 8;

const tools = { calculator, searchDb, getDocument, listDocuments };

async function seedDocument(
  db: Kysely<Database>,
  args: {
    title?: string;
    rawContent?: string;
    userId?: string | null;
    hash?: string;
    source?: string | null;
    meta?: unknown;
    chunks?: { index: number; text: string; embedding: number[] }[];
  } = {},
): Promise<number> {
  const document = await db
    .insertInto("documents")
    .values({
      title: args.title ?? "a document",
      raw_content: args.rawContent ?? "the body",
      content_hash: args.hash ?? `hash-${String(Math.random()).slice(2)}`,
      user_id: args.userId === undefined ? "u-1" : args.userId,
      source: args.source ?? null,
      partial_meta_data: args.meta === undefined ? null : toJson(args.meta),
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  if (args.chunks !== undefined) {
    await db
      .insertInto("document_chunks")
      .values(
        args.chunks.map((chunk) => ({
          document_id: document.id,
          chunk_index: chunk.index,
          chunk_text: chunk.text,
          embedding: toVec(chunk.embedding),
        })),
      )
      .execute();
  }

  return document.id;
}

/**
 * `toolError` returns a JSON *string*, not an object — the agent loop hands tool
 * results to the model verbatim, so the only stable way to assert one is to
 * parse it.
 */
const toolErrorOf = parseToolError;

let db: Kysely<Database>;
const ctx: ToolExecutionContext = {
  toolCallId: "call-1",
  callIndex: 1,
  callTotal: 1,
};

beforeEach(async () => {
  db = getDb();
  await truncateAll(db, "sqlite");
  installEmbeddingFake(aiClients("embedding"), embeddingFake(DIMENSIONS));
});

describe("vectorMath.calculateCosineSimilarity", () => {
  it("scores identical vectors as 1", () => {
    expect(calculateCosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 10);
  });

  it("scores orthogonal vectors as 0", () => {
    expect(calculateCosineSimilarity([1, 0], [0, 1])).toBe(0);
  });

  it("scores opposite vectors as -1", () => {
    expect(calculateCosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 10);
  });

  it("returns 0 for mismatched dimensions instead of throwing", () => {
    expect(calculateCosineSimilarity([1, 2, 3], [1, 2])).toBe(0);
  });

  it("returns 0 when either vector is all zeros", () => {
    expect(calculateCosineSimilarity([0, 0], [1, 2])).toBe(0);
    expect(calculateCosineSimilarity([1, 2], [0, 0])).toBe(0);
  });

  it("returns 0 for two empty vectors", () => {
    expect(calculateCosineSimilarity([], [])).toBe(0);
  });
});

describe("checkpoint helpers", () => {
  it("wraps progress with the default version", () => {
    const wrapped = checkpoint({ phase: "collect", state: { urls: [] } });

    expect(wrapped).toEqual({
      version: DEFAULT_CHECKPOINT_VERSION,
      phase: "collect",
      roundsDone: undefined,
      state: { urls: [] },
    });
  });

  it("honours an explicit version and round count", () => {
    const wrapped = checkpoint({
      phase: "critique",
      state: { done: true },
      version: 3,
      roundsDone: 2,
    });

    expect(wrapped).toEqual({
      version: 3,
      phase: "critique",
      roundsDone: 2,
      state: { done: true },
    });
  });

  it("restores progress into the caller's own state object", () => {
    const target = { urls: [] as string[], budget: 10 };

    const returned = restore(
      target,
      { version: 1, phase: "collect", state: { urls: ["a"], budget: 99 } },
      (into, from) => {
        into.urls.push(...from.urls);
      },
    );

    // The same object is returned and mutated, so config-driven fields the
    // caller set survive the restore.
    expect(returned).toBe(target);
    expect(target).toEqual({ urls: ["a"], budget: 10 });
  });

  it("parses a checkpoint this build understands", () => {
    const spec = { version: 1, phases: ["collect", "critique"] as const };

    const parsed = parseCheckpoint(
      { version: 1, phase: "collect", roundsDone: 2, state: { urls: ["a"] } },
      spec,
    );

    expect(parsed).toEqual({
      version: 1,
      phase: "collect",
      roundsDone: 2,
      state: { urls: ["a"] },
    });
  });

  it("rejects a checkpoint from another version", () => {
    const spec = { version: 2, phases: ["collect"] as const };

    expect(
      parseCheckpoint({ version: 1, phase: "collect", state: {} }, spec),
    ).toBeNull();
  });

  it("rejects a phase this build no longer knows", () => {
    const spec = { version: 1, phases: ["collect"] as const };

    expect(
      parseCheckpoint({ version: 1, phase: "retired", state: {} }, spec),
    ).toBeNull();
  });

  it("rejects a non-object, a missing phase and a non-object state", () => {
    const spec = { version: 1, phases: ["collect"] as const };

    expect(parseCheckpoint("a string", spec)).toBeNull();
    expect(parseCheckpoint(null, spec)).toBeNull();
    expect(parseCheckpoint({ version: 1, state: {} }, spec)).toBeNull();
    expect(
      parseCheckpoint({ version: 1, phase: "collect", state: "flat" }, spec),
    ).toBeNull();
  });

  it("drops a roundsDone that is not a number", () => {
    const spec = { version: 1, phases: ["collect"] as const };

    const parsed = parseCheckpoint(
      { version: 1, phase: "collect", roundsDone: "two", state: {} },
      spec,
    );

    expect(parsed).toEqual({
      version: 1,
      phase: "collect",
      roundsDone: undefined,
      state: {},
    });
  });
});

describe("calculator tool", () => {
  it("evaluates an arithmetic expression", async () => {
    const handler = tools.calculator();

    expect(await handler({ expression: "2 + 2" }, ctx)).toBe("4");
  });

  it("handles precedence and parentheses", async () => {
    const handler = tools.calculator();

    expect(await handler({ expression: "(2 + 3) * 4" }, ctx)).toBe("20");
  });

  it("rejects a non-string expression", async () => {
    const handler = tools.calculator();

    expect(toolErrorOf(await handler({ expression: 42 }, ctx))).toEqual({
      code: "INVALID_EXPRESSION",
      message: "Expression must be a string.",
    });
  });

  it("reports a math failure instead of throwing", async () => {
    const handler = tools.calculator();

    const result = await handler({ expression: "2 +* 3" }, ctx);

    expect(toolErrorOf(result).code).toBe("MATH_EVALUATION_FAILED");
    expect(toolErrorOf(result).message).toBe("Value expected (char 4)");
  });
});

describe("searchDb tool", () => {
  it("maps database rows onto the tool's result shape", async () => {
    const query = "indexed question";
    const vector = embeddingVector(query, DIMENSIONS);
    await seedDocument(db, {
      title: "the title",
      chunks: [{ index: 3, text: "the chunk", embedding: vector }],
    });

    const result = await tools.searchDb()(
      {
        query,
        limit: 5,
        offset: 0,
        similarity: 0.5,
      },
      ctx,
    );

    expect(result).toMatchObject({
      results: [
        {
          title: "the title",
          content: "the chunk",
          chunkIndex: 3,
          chunkId: expect.any(Number) as number,
          documentId: expect.any(Number) as number,
          similarity: expect.any(Number) as number,
        },
      ],
    });
  });

  it("returns the chunk source and filters on an exact source", async () => {
    const query = "shared question";
    const vector = embeddingVector(query, DIMENSIONS);
    await seedDocument(db, {
      title: "uploaded doc",
      hash: "uploaded-hash",
      source: "uploaded",
      chunks: [{ index: 0, text: "uploaded chunk", embedding: vector }],
    });
    await seedDocument(db, {
      title: "scraped doc",
      hash: "scraped-hash",
      source: "scraped",
      chunks: [{ index: 0, text: "scraped chunk", embedding: vector }],
    });

    const all = (await tools.searchDb()(
      { query, limit: 10, offset: 0, similarity: 0.5 },
      ctx,
    )) as { results: { source: string | null; content: string }[] };

    expect(all.results.map((row) => row.source).sort()).toEqual([
      "scraped",
      "uploaded",
    ]);

    const filtered = (await tools.searchDb()(
      { query, limit: 10, offset: 0, similarity: 0.5, source: "scraped" },
      ctx,
    )) as { results: { source: string | null; content: string }[] };

    expect(filtered.results).toHaveLength(1);
    expect(filtered.results[0]?.content).toBe("scraped chunk");
    expect(filtered.results[0]?.source).toBe("scraped");
  });

  it("returns an empty result list rather than an error on a miss", async () => {
    const result = await tools.searchDb()(
      {
        query: "nothing indexed",
        limit: 5,
        offset: 0,
        similarity: 0.99,
      },
      ctx,
    );

    expect(result).toEqual({ results: [] });
  });

  it("reports a validation failure for a bad argument", async () => {
    const result = await tools.searchDb()({ query: "q" }, ctx);

    expect(toolErrorOf(result).code).toBe("VALIDATION_ERROR");
    // The issues are serialised into the message so the model can self-correct.
    expect(JSON.parse(toolErrorOf(result).message)).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: ["limit"] })]),
    );
  });

  it("reports a search failure instead of throwing", async () => {
    // A limit the model rejects as out of range surfaces as a tool error.
    const result = await tools.searchDb()(
      {
        query: "q",
        limit: 500,
        offset: 0,
        similarity: 0.5,
      },
      ctx,
    );

    expect(toolErrorOf(result)).toEqual({
      code: "DB_SEARCH_FAILED",
      message: "Database search failed or returned an invalid response.",
    });
  });

  it("scopes searchDb results to userId when provided and searches all documents when omitted", async () => {
    const query = "quarterly numbers";
    const vector = embeddingVector(query, DIMENSIONS);
    await seedDocument(db, {
      title: "u1 doc",
      userId: "u-1",
      chunks: [{ index: 0, text: "u1 revenue", embedding: vector }],
    });
    await seedDocument(db, {
      title: "u2 doc",
      userId: "u-2",
      chunks: [{ index: 0, text: "u2 revenue", embedding: vector }],
    });

    const scoped = (await tools.searchDb("u-1")(
      { query, limit: 5, offset: 0, similarity: 0.5 },
      ctx,
    )) as { results: { content: string }[] };
    expect(scoped.results.map((r) => r.content)).toEqual(["u1 revenue"]);

    const unscoped = (await tools.searchDb()(
      { query, limit: 5, offset: 0, similarity: 0.5 },
      ctx,
    )) as { results: { content: string }[] };
    expect(unscoped.results.map((r) => r.content).sort()).toEqual([
      "u1 revenue",
      "u2 revenue",
    ]);
  });
});

describe("listDocuments tool", () => {
  it("returns an empty page when the user has no documents", async () => {
    const result = await tools.listDocuments("u-1")({}, ctx);

    expect(result).toStrictEqual({
      documents: [],
      total: 0,
      limit: 20,
      offset: 0,
      hasMore: false,
    });
  });

  it("lists only the caller's documents newest-first with chunkCount and bounded preview", async () => {
    const olderId = await seedDocument(db, {
      title: "Older report",
      rawContent: "First\n\n   line   with   extra spaces",
      userId: "u-1",
      chunks: [
        {
          index: 0,
          text: "c0",
          embedding: embeddingVector("c0", DIMENSIONS),
        },
        {
          index: 1,
          text: "c1",
          embedding: embeddingVector("c1", DIMENSIONS),
        },
      ],
    });
    const newerId = await seedDocument(db, {
      title: "Newer brief",
      rawContent: "abcdefghij".repeat(30),
      userId: "u-1",
    });
    // Another user's document and an unowned document must stay invisible.
    await seedDocument(db, { title: "Other user", userId: "u-2" });
    await seedDocument(db, { title: "Unowned", userId: null });

    const result = (await tools.listDocuments("u-1")({}, ctx)) as {
      documents: {
        id: number;
        title: string;
        createdAt: string;
        chunkCount: number;
        preview: string;
      }[];
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
    };

    expect(result.total).toBe(2);
    expect(result.limit).toBe(20);
    expect(result.offset).toBe(0);
    expect(result.hasMore).toBe(false);
    expect(result.documents.map((d) => d.id)).toStrictEqual([newerId, olderId]);

    expect(result.documents[0]).toMatchObject({
      id: newerId,
      title: "Newer brief",
      chunkCount: 0,
      preview: `${"abcdefghij".repeat(20)}...`,
    });
    expect(result.documents[0]?.createdAt.length).toBeGreaterThan(0);

    expect(result.documents[1]).toMatchObject({
      id: olderId,
      title: "Older report",
      chunkCount: 2,
      preview: "First line with extra spaces",
    });
  });

  it("lists shared scraped documents across owners when no user id is given", async () => {
    const aliceCrawl = await seedDocument(db, {
      userId: "u-1",
      source: "scraped",
      title: "Alice crawl",
    });
    const bobCrawl = await seedDocument(db, {
      userId: "u-2",
      source: "scraped",
      title: "Bob crawl",
    });
    await seedDocument(db, {
      userId: "u-1",
      source: "uploaded",
      title: "Alice upload",
    });

    const page = (await tools.listDocuments(undefined, {
      source: "scraped",
    })({}, ctx)) as {
      documents: { id: number; source: string | null }[];
      total: number;
    };

    expect(page.total).toBe(2);
    expect(page.documents.map((doc) => doc.id).sort((a, b) => a - b)).toEqual(
      [aliceCrawl, bobCrawl].sort((a, b) => a - b),
    );
    expect(page.documents.every((doc) => doc.source === "scraped")).toBe(true);
  });

  it("keeps an owner filter when one is given alongside a source", async () => {
    const mine = await seedDocument(db, {
      userId: "u-1",
      source: "scraped",
    });
    await seedDocument(db, { userId: "u-2", source: "scraped" });

    const page = (await tools.listDocuments("u-1", {
      source: "scraped",
    })({}, ctx)) as {
      documents: { id: number }[];
      total: number;
    };

    expect(page.total).toBe(1);
    expect(page.documents.map((doc) => doc.id)).toEqual([mine]);
  });

  it("always returns each document's source and omits metadata unless asked", async () => {
    const withSourceId = await seedDocument(db, {
      title: "Crawled page",
      userId: "u-1",
      source: "scraped",
      meta: { url: "https://docs.acme.test/pricing" },
    });
    const withoutSourceId = await seedDocument(db, {
      title: "Uploaded file",
      userId: "u-1",
    });

    const plain = (await tools.listDocuments("u-1")({}, ctx)) as {
      documents: {
        id: number;
        source: string | null;
        partial_meta_data?: unknown;
      }[];
    };

    const byId = new Map(plain.documents.map((doc) => [doc.id, doc]));
    expect(byId.get(withSourceId)?.source).toBe("scraped");
    expect(byId.get(withoutSourceId)?.source).toBeNull();
    // The meta column is not even read when `returnMeta` is off, so the key
    // must be absent rather than present-and-null.
    expect(byId.get(withSourceId)).not.toHaveProperty("partial_meta_data");

    const withMeta = (await tools.listDocuments("u-1", {
      returnMeta: true,
    })({}, ctx)) as {
      documents: {
        id: number;
        source: string | null;
        partial_meta_data?: unknown;
      }[];
    };

    const metaById = new Map(withMeta.documents.map((doc) => [doc.id, doc]));
    expect(metaById.get(withSourceId)?.source).toBe("scraped");
    expect(metaById.get(withSourceId)?.partial_meta_data).toEqual({
      url: "https://docs.acme.test/pricing",
    });
    // A document with no stored metadata still has no key, not a null one.
    expect(metaById.get(withoutSourceId)).not.toHaveProperty(
      "partial_meta_data",
    );
  });

  it("paginates with limit and offset and reports hasMore accurately", async () => {
    const ids: number[] = [];
    for (let i = 1; i <= 5; i += 1) {
      ids.push(
        await seedDocument(db, {
          title: `Doc ${String(i)}`,
          rawContent: `Body ${String(i)}`,
          userId: "u-1",
        }),
      );
    }

    const page1 = (await tools.listDocuments("u-1")(
      { limit: 2, offset: 0 },
      ctx,
    )) as {
      documents: { id: number }[];
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
    };
    expect(page1.documents.map((d) => d.id)).toStrictEqual([ids[4], ids[3]]);
    expect(page1.total).toBe(5);
    expect(page1.limit).toBe(2);
    expect(page1.offset).toBe(0);
    expect(page1.hasMore).toBe(true);

    const page2 = (await tools.listDocuments("u-1")(
      { limit: 2, offset: 2 },
      ctx,
    )) as {
      documents: { id: number }[];
      hasMore: boolean;
    };
    expect(page2.documents.map((d) => d.id)).toStrictEqual([ids[2], ids[1]]);
    expect(page2.hasMore).toBe(true);

    const page3 = (await tools.listDocuments("u-1")(
      { limit: 2, offset: 4 },
      ctx,
    )) as {
      documents: { id: number }[];
      hasMore: boolean;
    };
    expect(page3.documents.map((d) => d.id)).toStrictEqual([ids[0]]);
    expect(page3.hasMore).toBe(false);

    const pastEnd = await tools.listDocuments("u-1")(
      { limit: 2, offset: 10 },
      ctx,
    );
    expect(pastEnd).toStrictEqual({
      documents: [],
      total: 5,
      limit: 2,
      offset: 10,
      hasMore: false,
    });
  });

  it("respects custom defaultLimit, maxLimit, and previewChars options", async () => {
    await seedDocument(db, {
      title: "First",
      rawContent: "Hidden body",
      userId: "u-1",
    });
    await seedDocument(db, {
      title: "Second",
      rawContent: "Hidden body 2",
      userId: "u-1",
    });

    const page = (await tools.listDocuments("u-1", {
      defaultLimit: 1,
      maxLimit: 5,
      previewChars: 0,
    })({}, ctx)) as {
      documents: { title: string; preview: string }[];
      limit: number;
      hasMore: boolean;
    };
    expect(page.limit).toBe(1);
    expect(page.hasMore).toBe(true);
    expect(page.documents).toHaveLength(1);
    expect(page.documents[0]?.title).toBe("Second");
    expect(page.documents[0]?.preview).toBe("");

    const tooWide = await tools.listDocuments("u-1", { maxLimit: 5 })(
      { limit: 6 },
      ctx,
    );
    expect(toolErrorOf(tooWide)).toEqual({
      code: "VALIDATION_ERROR",
      message: "limit must be at most 5.",
    });
  });

  it("rejects out-of-range or non-integer pagination arguments", async () => {
    for (const invalid of [
      { limit: 0 },
      { limit: 101 },
      { limit: 1.5 },
      { offset: -1 },
      { offset: "0" },
    ]) {
      expect(
        toolErrorOf(await tools.listDocuments("u-1")(invalid, ctx)).code,
      ).toBe("VALIDATION_ERROR");
    }
  });

  it("reports LIST_DOCUMENTS_FAILED when the query throws", async () => {
    const isolatedEnv = await loadConfig({ logger: libLogger });
    try {
      const isolatedDb = isolatedEnv.mod.getDb();
      const { listDocuments: isolatedListDocuments } =
        await import("~/tools/common-tools-handlers/listDocuments.js");
      await isolatedDb.schema.dropTable("documents").execute();
      const result = await isolatedListDocuments("u-1")({}, ctx);
      expect(toolErrorOf(result)).toEqual({
        code: "LIST_DOCUMENTS_FAILED",
        message: "Unable to list documents.",
      });
    } finally {
      await isolatedEnv.cleanup();
    }
  });
});

describe("getDocument tool", () => {
  it("returns the document body when no chunk window is asked for", async () => {
    const documentId = await seedDocument(db, {
      title: "titled",
      rawContent: "the whole body",
    });

    const result = await tools.getDocument("u-1")({ documentId }, ctx);

    expect(result).toMatchObject({
      id: documentId,
      title: "titled",
      content: "the whole body",
      chunkCount: 0,
      nextChunkStart: null,
    });
  });

  it("reports NOT_FOUND for another user's document", async () => {
    const documentId = await seedDocument(db, { userId: "u-2" });

    expect(
      toolErrorOf(await tools.getDocument("u-1")({ documentId }, ctx)),
    ).toEqual({
      code: "NOT_FOUND",
      message: "Document not found or access denied.",
    });
  });

  it("reads another owner's scraped document when no user id is given", async () => {
    const documentId = await seedDocument(db, {
      userId: "u-2",
      source: "scraped",
      rawContent: "public crawl",
    });

    const result = await tools.getDocument(undefined, { source: "scraped" })(
      { documentId },
      ctx,
    );

    expect(result).toMatchObject({
      id: documentId,
      content: "public crawl",
      source: "scraped",
    });
  });

  it("refuses an uploaded document through an unscoped scrape read", async () => {
    const documentId = await seedDocument(db, {
      userId: "u-2",
      source: "uploaded",
    });

    expect(
      toolErrorOf(
        await tools.getDocument(undefined, { source: "scraped" })(
          { documentId },
          ctx,
        ),
      ),
    ).toEqual({
      code: "NOT_FOUND",
      message: "Document not found or access denied.",
    });
  });

  it("still enforces the owner when a user id is given", async () => {
    const documentId = await seedDocument(db, {
      userId: "u-2",
      source: "scraped",
    });

    expect(
      toolErrorOf(
        await tools.getDocument("u-1", { source: "scraped" })(
          { documentId },
          ctx,
        ),
      ),
    ).toEqual({
      code: "NOT_FOUND",
      message: "Document not found or access denied.",
    });
  });

  it("requires chunkStart and chunkEnd together", async () => {
    const documentId = await seedDocument(db);

    const result = await tools.getDocument("u-1")(
      { documentId, chunkStart: 0 },
      ctx,
    );

    expect(toolErrorOf(result).code).toBe("VALIDATION_ERROR");
    expect(toolErrorOf(result).message).toBe(
      "Supply both inclusive chunk indexes, selecting at most 10 chunks.",
    );
  });

  it("rejects a chunkEnd before the chunkStart", async () => {
    const documentId = await seedDocument(db);

    const result = await tools.getDocument("u-1")(
      {
        documentId,
        chunkStart: 3,
        chunkEnd: 1,
      },
      ctx,
    );

    expect(toolErrorOf(result).code).toBe("VALIDATION_ERROR");
  });

  it("rejects a window wider than the per-read ceiling", async () => {
    const documentId = await seedDocument(db);

    // Ten chunks is the ceiling, so a range spanning eleven is refused.
    const result = await tools.getDocument("u-1")(
      {
        documentId,
        chunkStart: 0,
        chunkEnd: 10,
      },
      ctx,
    );

    expect(toolErrorOf(result).code).toBe("VALIDATION_ERROR");
  });

  it("accepts a window exactly at the ceiling", async () => {
    const documentId = await seedDocument(db, {
      chunks: Array.from({ length: 10 }, (_, index) => ({
        index,
        text: `chunk ${String(index)}`,
        embedding: embeddingVector(`chunk ${String(index)}`, DIMENSIONS),
      })),
    });

    const result = await tools.getDocument("u-1")(
      {
        documentId,
        chunkStart: 0,
        chunkEnd: 9,
      },
      ctx,
    );

    expect(result).toMatchObject({ chunkStart: 0, chunkEnd: 9 });
    expect((result as { chunks: unknown[] }).chunks).toHaveLength(10);
  });

  it("reports a validation failure for a non-numeric id", async () => {
    const result = await tools.getDocument("u-1")({ documentId: "one" }, ctx);

    expect(toolErrorOf(result).code).toBe("VALIDATION_ERROR");
  });

  it("forwards custom token ceilings to the reader", async () => {
    const documentId = await seedDocument(db, { rawContent: "y".repeat(200) });

    const result = await tools.getDocument("u-1", {
      charsPerToken: 4,
      maxDocTokens: 5,
      chunkTokenCap: 5,
      maxChunksPerRead: 10,
    })({ documentId }, ctx);

    expect((result as { content: string }).content).toHaveLength(20);
  });

  it("returns the document source and only includes metadata when asked", async () => {
    const documentId = await seedDocument(db, {
      title: "Crawled page",
      rawContent: "page body",
      source: "scraped",
      meta: { url: "https://docs.acme.test/pricing" },
      chunks: [
        {
          index: 0,
          text: "page body",
          embedding: embeddingVector("page body", DIMENSIONS),
        },
      ],
    });

    const withoutMeta = (await tools.getDocument("u-1")(
      { documentId },
      ctx,
    )) as {
      source: string | null;
      partial_meta_data?: unknown;
    };

    expect(withoutMeta.source).toBe("scraped");
    expect(withoutMeta).not.toHaveProperty("partial_meta_data");

    const withMeta = (await tools.getDocument("u-1", {
      returnDocumentMeta: true,
    })({ documentId }, ctx)) as {
      source: string | null;
      partial_meta_data?: unknown;
    };

    expect(withMeta.source).toBe("scraped");
    expect(withMeta.partial_meta_data).toEqual({
      url: "https://docs.acme.test/pricing",
    });

    // The chunked branch has to carry the same fields, not just the inline one.
    const chunked = (await tools.getDocument("u-1", {
      returnDocumentMeta: true,
    })({ documentId, chunkStart: 0, chunkEnd: 0 }, ctx)) as {
      source: string | null;
      partial_meta_data?: unknown;
    };

    expect(chunked.source).toBe("scraped");
    expect(chunked.partial_meta_data).toEqual({
      url: "https://docs.acme.test/pricing",
    });
  });

  it("reports a null source for a document ingested without one", async () => {
    const documentId = await seedDocument(db, { title: "Plain upload" });

    const result = (await tools.getDocument("u-1", {
      returnDocumentMeta: true,
    })({ documentId }, ctx)) as {
      source: string | null;
      partial_meta_data?: unknown;
    };

    expect(result.source).toBeNull();
    expect(result).not.toHaveProperty("partial_meta_data");
  });

  it("reports DOCUMENT_FAILED when the read itself throws", async () => {
    const documentId = await seedDocument(db);

    // Dropping the table mid-flight makes the read throw a real error rather
    // than return null, which is the branch this asserts.
    await db.schema.dropTable("document_chunks").execute();

    const result = await tools.getDocument("u-1")({ documentId }, ctx);

    expect(toolErrorOf(result)).toEqual({
      code: "DOCUMENT_FAILED",
      message: "Unable to retrieve document.",
    });
  });
});

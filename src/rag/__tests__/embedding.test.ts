import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aiClients } from "~/config/config.js";
import {
  generateEmbedding,
  generateMatchingEmbedding,
} from "~/rag/embedding.js";
import { loadConfig, type LoadedConfig } from "~~/test/test-utils/config.js";
import {
  embeddingFake,
  embeddingVector,
  installEmbeddingFake,
} from "~~/test/test-utils/streamLlm";

/**
 * The two embedding entry points are thin wrappers over the configured
 * provider, so the behaviour worth pinning is what they select and enforce.
 *
 * Retrieval embeds documents with one model and queries with another, so the
 * helpers differ only in model name — but both must reject a vector whose
 * width disagrees with `embeddingConfig.dimensions`, because a mismatch
 * stored silently would poison every later similarity comparison.
 */

const DIMENSIONS = 8;

let fake: ReturnType<typeof embeddingFake>;

beforeEach(() => {
  fake = embeddingFake(DIMENSIONS);
  installEmbeddingFake(aiClients("embedding"), fake);
});

describe("generateEmbedding", () => {
  it("uses the retrieval model and returns the vector", async () => {
    const vector = await generateEmbedding("hello");

    expect(fake.inputs).toEqual(["hello"]);
    expect(fake.client.embeddings.create).toHaveBeenCalledWith({
      model: "test-retrieval",
      input: "hello",
    });
    expect(vector).toHaveLength(DIMENSIONS);
    expect(vector).toEqual(embeddingVector("hello", DIMENSIONS));
  });

  it("throws when the provider returns a different width", async () => {
    // The transport answers 16 values while the config claims 8, so the
    // guard — not the fake — is what has to fail the call.
    installEmbeddingFake(aiClients("embedding"), embeddingFake(16));

    await expect(generateEmbedding("wide")).rejects.toThrow(
      "The configured dimensions is not equal to what the embedding model returned. Use 16 in embeddingConfig.dimensions or a different model",
    );
  });
});

describe("generateMatchingEmbedding", () => {
  it("uses the matching model rather than the retrieval one", async () => {
    const vector = await generateMatchingEmbedding("a query");

    expect(fake.inputs).toEqual(["a query"]);
    expect(fake.client.embeddings.create).toHaveBeenCalledWith({
      model: "test-matching",
      input: "a query",
    });
    expect(vector).toHaveLength(DIMENSIONS);
    expect(vector).toEqual(embeddingVector("a query", DIMENSIONS));
  });

  it("throws when the provider returns a different width", async () => {
    installEmbeddingFake(aiClients("embedding"), embeddingFake(16));

    await expect(generateMatchingEmbedding("wide")).rejects.toThrow(
      "The configured dimensions is not equal to what the embedding model returned. Use 16 in embeddingConfig.dimensions or a different model",
    );
  });
});

describe("asymmetric prefixes (queryPrefix / documentPrefix)", () => {
  let env: LoadedConfig | undefined;

  afterEach(async () => {
    await env?.cleanup();
    env = undefined;
  });

  it("prepends queryPrefix for queries, documentPrefix for documents, and neither for matching", async () => {
    env = await loadConfig({
      dialect: "sqlite",
      dimensions: DIMENSIONS,
      overrides: {
        embeddingConfig: {
          dimensions: DIMENSIONS,
          matchingModel: "test-matching",
          retrievalModel: "test-retrieval",
          queryPrefix: "Query: ",
          documentPrefix: "Document: ",
        },
      },
    });
    const isolatedFake = embeddingFake(DIMENSIONS);
    installEmbeddingFake(env.mod.aiClients("embedding"), isolatedFake);

    const emb = await import("~/rag/embedding.js");

    const defaultQueryVec = await emb.generateEmbedding("password reset");
    const explicitQueryVec = await emb.generateEmbedding(
      "password reset",
      "query",
    );
    const documentVec = await emb.generateEmbedding("reset flow", "document");
    const matchingVec = await emb.generateMatchingEmbedding("password reset");

    expect(isolatedFake.inputs).toEqual([
      "Query: password reset",
      "Query: password reset",
      "Document: reset flow",
      "password reset",
    ]);
    expect(defaultQueryVec).toEqual(
      embeddingVector("Query: password reset", DIMENSIONS),
    );
    expect(explicitQueryVec).toEqual(defaultQueryVec);
    expect(documentVec).toEqual(
      embeddingVector("Document: reset flow", DIMENSIONS),
    );
    expect(matchingVec).toEqual(embeddingVector("password reset", DIMENSIONS));
  });

  it("treats empty and whitespace-only prefixes as a no-op", async () => {
    env = await loadConfig({
      dialect: "sqlite",
      dimensions: DIMENSIONS,
      overrides: {
        embeddingConfig: {
          dimensions: DIMENSIONS,
          matchingModel: "test-matching",
          retrievalModel: "test-retrieval",
          queryPrefix: "   ",
          documentPrefix: "",
        },
      },
    });
    const isolatedFake = embeddingFake(DIMENSIONS);
    installEmbeddingFake(env.mod.aiClients("embedding"), isolatedFake);

    const emb = await import("~/rag/embedding.js");

    await emb.generateEmbedding("plain query");
    await emb.generateEmbedding("plain chunk", "document");

    expect(isolatedFake.inputs).toEqual(["plain query", "plain chunk"]);
  });

  it("uses documentPrefix in prepareScrape and queryPrefix in searchDbDocs without altering stored chunk text", async () => {
    env = await loadConfig({
      dialect: "sqlite",
      dimensions: DIMENSIONS,
      overrides: {
        embeddingConfig: {
          dimensions: DIMENSIONS,
          matchingModel: "test-matching",
          retrievalModel: "test-retrieval",
          queryPrefix: "Query: ",
          documentPrefix: "Document: ",
        },
      },
    });
    const isolatedFake = embeddingFake(DIMENSIONS);
    installEmbeddingFake(env.mod.aiClients("embedding"), isolatedFake);

    const { prepareScrape } = await import("~/rag/prepareScrape.js");
    const { savePreparedDocument } =
      await import("~/models/saveUploadedScrapedFile.js");
    const { searchDbDocs } = await import("~/models/searchDbDocs.js");

    const prepared = await prepareScrape("Auth Guide", "reset flow body", {});
    expect(prepared.fullContent).toBe("reset flow body");
    expect(prepared.chunks[0].chunkText).toBe("reset flow body");
    expect(prepared.chunks[0].embedding).toEqual(
      embeddingVector("Document: reset flow body", DIMENSIONS),
    );

    const saved = await savePreparedDocument(
      {
        title: prepared.title,
        fullContent: prepared.fullContent,
        chunks: prepared.chunks,
      },
      "u-prefix",
    );
    expect(saved.status).toBe("ingested");

    await searchDbDocs(
      { query: "reset flow", limit: 5, offset: 0, similarity: 0.3 },
      "u-prefix",
    );

    expect(isolatedFake.inputs).toEqual([
      "Document: reset flow body",
      "Query: reset flow",
    ]);
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import { aiClients } from "~/config/config.js";
import {
  generateEmbedding,
  generateMatchingEmbedding,
} from "~/rag/embedding.js";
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

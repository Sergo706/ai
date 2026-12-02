import { beforeEach, describe, expect, it } from "vitest";
import { aiClients } from "~/config/config.js";
import { filterAdaptiveChunks } from "~/rag/filterAdaptiveChunks.js";
import type { PreparedChunk } from "~/types/PrepareScrape.js";
import {
  embeddingFake,
  installEmbeddingFake,
} from "~~/test/test-utils/streamLlm";

/**
 * The adaptive chunk filter: coverage ranking, the duplicate gate and the
 * authority bypass.
 *
 * These run against the real configured embedding transport (a deterministic
 * fake behind the real client), so the matching vectors are produced by the
 * same code path production uses rather than by a hand-written stub.
 */

const DIMENSIONS = 8;

let fake: ReturnType<typeof embeddingFake>;

beforeEach(() => {
  fake = embeddingFake(DIMENSIONS);
  installEmbeddingFake(aiClients("embedding"), fake);
});

describe("filterAdaptiveChunks", () => {
  const config = {
    candidateLimit: 10,
    minCoverage: 0,
    duplicateThreshold: 0.9,
    embeddingConcurrency: 2,
  };

  function chunk(
    index: number,
    text: string,
    embedding: number[],
  ): PreparedChunk {
    return { chunkIndex: index, chunkText: text, embedding };
  }

  it("returns empty results for no incoming chunks", async () => {
    const result = await filterAdaptiveChunks(
      [1, 0, 0, 0, 0, 0, 0, 0],
      [],
      [],
      config,
    );

    expect(result).toEqual({
      acceptedChunks: [],
      newMatchingVectors: [],
      acceptedByAuthority: 0,
      rejectedAsDuplicate: 0,
    });
  });

  it("scores chunks by coverage and keeps the best ones", async () => {
    const query = [1, 0, 0, 0, 0, 0, 0, 0];
    const chunks = [
      chunk(0, "orthogonal", [0, 1, 0, 0, 0, 0, 0, 0]),
      chunk(1, "identical", [1, 0, 0, 0, 0, 0, 0, 0]),
    ];

    const result = await filterAdaptiveChunks(query, chunks, [], {
      ...config,
      candidateLimit: 1,
    });

    expect(result.acceptedChunks).toHaveLength(1);
    expect(result.acceptedChunks[0].chunkText).toBe("identical");
    expect(result.acceptedChunks[0].coverageScore).toBeCloseTo(1, 10);
  });

  it("drops chunks below minCoverage", async () => {
    const query = [1, 0, 0, 0, 0, 0, 0, 0];

    const result = await filterAdaptiveChunks(
      query,
      [chunk(0, "orthogonal", [0, 1, 0, 0, 0, 0, 0, 0])],
      [],
      { ...config, minCoverage: 0.5 },
    );

    expect(result.acceptedChunks).toEqual([]);
  });

  it("rejects a chunk whose matching vector duplicates a known one", async () => {
    const query = [1, 0, 0, 0, 0, 0, 0, 0];
    // The fake embeds deterministically, so embedding the same text twice
    // produces the same vector and the second chunk is a duplicate.
    const first = await filterAdaptiveChunks(
      query,
      [chunk(0, "same text", [1, 0, 0, 0, 0, 0, 0, 0])],
      [],
      config,
    );

    expect(first.acceptedChunks).toHaveLength(1);

    const second = await filterAdaptiveChunks(
      query,
      [chunk(0, "same text", [1, 0, 0, 0, 0, 0, 0, 0])],
      first.newMatchingVectors,
      config,
    );

    expect(second.acceptedChunks).toEqual([]);
    expect(second.rejectedAsDuplicate).toBe(1);
    expect(second.acceptedByAuthority).toBe(0);
  });

  it("accepts a duplicate when the authority check bypasses dedupe", async () => {
    const query = [1, 0, 0, 0, 0, 0, 0, 0];
    const known = await filterAdaptiveChunks(
      query,
      [chunk(0, "same text", [1, 0, 0, 0, 0, 0, 0, 0])],
      [],
      config,
    );

    const result = await filterAdaptiveChunks(
      query,
      [chunk(0, "same text", [1, 0, 0, 0, 0, 0, 0, 0])],
      known.newMatchingVectors,
      { ...config, byPassAuthorityDedupe: () => true },
    );

    expect(result.acceptedChunks).toHaveLength(1);
    expect(result.acceptedByAuthority).toBe(1);
    expect(result.rejectedAsDuplicate).toBe(0);
  });

  it("counts a non-duplicate as a plain acceptance, not an authority one", async () => {
    const query = [1, 0, 0, 0, 0, 0, 0, 0];

    const result = await filterAdaptiveChunks(
      query,
      [chunk(0, "unique text", [1, 0, 0, 0, 0, 0, 0, 0])],
      [],
      { ...config, byPassAuthorityDedupe: () => false },
    );

    expect(result.acceptedChunks).toHaveLength(1);
    expect(result.acceptedByAuthority).toBe(0);
  });

  it("embeds every candidate once", async () => {
    const query = [1, 0, 0, 0, 0, 0, 0, 0];

    const result = await filterAdaptiveChunks(
      query,
      [
        chunk(0, "text one", [1, 0, 0, 0, 0, 0, 0, 0]),
        chunk(1, "text two", [1, 0, 0, 0, 0, 0, 0, 0]),
      ],
      [],
      config,
    );

    expect(fake.inputs).toEqual(["text one", "text two"]);
    // Both candidates were embedded, but their matching vectors are identical
    // (the fake is deterministic), so the second is a duplicate and only one
    // vector is kept.
    expect(fake.inputs).toHaveLength(2);
    expect(result.newMatchingVectors).toHaveLength(1);
    expect(result.rejectedAsDuplicate).toBe(1);
  });
});

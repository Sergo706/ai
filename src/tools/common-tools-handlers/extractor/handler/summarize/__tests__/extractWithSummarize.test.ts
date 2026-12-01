import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AssetLikeHtmlFetchError,
  type ExtractedLinkContent,
} from "@steipete/summarize-core/content";
import { loadConfig } from "~~/test/test-utils/config";

/**
 * The extraction layer is exercised against a stubbed client, not the real
 * library: the real one shells out to yt-dlp/whisper.cpp/ffmpeg and hits the
 * network, which a unit test must not do. What is tested here is our own
 * contract — configuration, the usability floor, and the adaptation into
 * `CrawlResultItem` — because that is the part this repo owns.
 */

const h = vi.hoisted(() => ({
  fetchLinkContent: vi.fn<(url: string, opts?: unknown) => Promise<unknown>>(),
  createLinkPreviewClient: vi.fn(),
}));

vi.mock("@steipete/summarize-core/content", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    createLinkPreviewClient: h.createLinkPreviewClient,
  };
});

import { extractManyWithSummarize } from "../extractManyWithSummarize.js";
import { extractWithSummarize } from "../extractWithSummarize.js";
import { resetSummarizeClient } from "../client.js";
import { RequestAbortedError } from "../../../../../execution/errors.js";
import {
  ContentTooShortError,
  ExtractionDeadlineError,
  NotExtractableError,
} from "../summarizeErrors.js";
import { libLog } from "~~/test/test-utils/logger.js";

function extracted(
  overrides: Partial<ExtractedLinkContent> = {},
): ExtractedLinkContent {
  return {
    url: "https://example.com/article",
    title: "An article",
    description: "A description",
    siteName: "Example",
    content: "x".repeat(500),
    truncated: false,
    totalCharacters: 500,
    wordCount: 80,
    transcriptCharacters: null,
    transcriptLines: null,
    transcriptWordCount: null,
    transcriptSource: null,
    transcriptionProvider: null,
    transcriptMetadata: null,
    transcriptSegments: null,
    transcriptTimedText: null,
    mediaDurationSeconds: null,
    sourceMetrics: null,
    video: null,
    isVideoOnly: false,
    diagnostics: {} as ExtractedLinkContent["diagnostics"],
    ...overrides,
  };
}

beforeEach(() => {
  h.fetchLinkContent.mockReset();
  h.createLinkPreviewClient.mockReset();
  h.createLinkPreviewClient.mockReturnValue({
    fetchLinkContent: h.fetchLinkContent,
  });
  resetSummarizeClient();
  vi.clearAllMocks();
});

describe("extractWithSummarize", () => {
  it("passes the URL and our budgets to the library", async () => {
    h.fetchLinkContent.mockResolvedValue(extracted());

    await extractWithSummarize("https://example.com/article");

    const [url, options] = h.fetchLinkContent.mock.calls[0];
    expect(url).toBe("https://example.com/article");
    expect(options).toMatchObject({
      format: "markdown",
      markdownMode: "readability",
      youtubeTranscript: "auto",
      mediaTranscript: "auto",
      transcriptTimestamps: false,
      throwOnAssetLikeHtmlError: true,
    });
  });

  it("throws when the body is under the character floor", async () => {
    h.fetchLinkContent.mockResolvedValue(
      extracted({ content: "enable javascript", title: "Just a moment" }),
    );

    await expect(
      extractWithSummarize("https://example.com"),
    ).rejects.toBeInstanceOf(ContentTooShortError);
  });

  it("reports the counts on the too-short error", async () => {
    h.fetchLinkContent.mockResolvedValue(extracted({ content: "abc" }));

    const error = await extractWithSummarize("https://example.com", {
      minCharacters: 50,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ContentTooShortError);
    expect((error as ContentTooShortError).characters).toBe(3);
    expect((error as ContentTooShortError).minimum).toBe(50);
    expect((error as ContentTooShortError).url).toBe("https://example.com");
  });

  it("honours a per-call minimum instead of the configured one", async () => {
    h.fetchLinkContent.mockResolvedValue(
      extracted({ content: "x".repeat(20) }),
    );

    await expect(
      extractWithSummarize("https://example.com", {
        minCharacters: 10,
      }),
    ).resolves.toMatchObject({ characters: 20 });
  });

  it("prefers the transcript when it is longer than the page body", async () => {
    h.fetchLinkContent.mockResolvedValue(
      extracted({
        content: "short page",
        transcriptTimedText: "w".repeat(900),
        transcriptWordCount: 150,
        transcriptSource: "yt-dlp",
        video: { kind: "youtube", url: "https://youtube.com/watch?v=abc" },
      }),
    );

    const result = await extractWithSummarize(
      "https://youtube.com/watch?v=abc",
    );

    expect(result.content).toHaveLength(900);
    expect(result.fromTranscript).toBe(true);
    expect(result.transcriptSource).toBe("yt-dlp");
    expect(result.videoUrl).toBe("https://youtube.com/watch?v=abc");
    expect(result.wordCount).toBe(150);
  });

  it("keeps the page body when it is the longer of the two", async () => {
    h.fetchLinkContent.mockResolvedValue(
      extracted({
        content: "p".repeat(800),
        transcriptTimedText: "t".repeat(100),
      }),
    );

    const result = await extractWithSummarize("https://example.com");

    expect(result.fromTranscript).toBe(false);
    expect(result.content).toHaveLength(800);
  });

  it("counts words from the page when the transcript has no word count", async () => {
    h.fetchLinkContent.mockResolvedValue(
      extracted({
        content: "short page",
        transcriptTimedText: "w".repeat(900),
        transcriptWordCount: null,
        wordCount: 42,
      }),
    );

    const result = await extractWithSummarize("https://example.com");

    expect(result.fromTranscript).toBe(true);
    expect(result.wordCount).toBe(42);
  });

  it("falls back to the URL when the page has no title", async () => {
    h.fetchLinkContent.mockResolvedValue(extracted({ title: "   " }));

    const result = await extractWithSummarize("https://example.com/page");

    expect(result.title).toBe("https://example.com/page");
  });

  it("treats blank metadata as absent rather than empty strings", async () => {
    h.fetchLinkContent.mockResolvedValue(
      extracted({ description: "  ", siteName: "" }),
    );

    const result = await extractWithSummarize("https://example.com");

    expect(result.description).toBeNull();
    expect(result.siteName).toBeNull();
  });

  it("builds the client once across calls", async () => {
    h.fetchLinkContent.mockResolvedValue(extracted());

    await extractWithSummarize("https://a.com");
    await extractWithSummarize("https://b.com");

    expect(h.createLinkPreviewClient).toHaveBeenCalledTimes(1);
  });

  it("rebuilds the client after a reset", async () => {
    h.fetchLinkContent.mockResolvedValue(extracted());

    await extractWithSummarize("https://a.com");
    resetSummarizeClient();
    await extractWithSummarize("https://b.com");

    expect(h.createLinkPreviewClient).toHaveBeenCalledTimes(2);
  });

  it("propagates library failures unchanged", async () => {
    const failure = new Error("dns blocked");
    h.fetchLinkContent.mockRejectedValue(failure);

    await expect(extractWithSummarize("https://x.com")).rejects.toBe(failure);
  });
});

describe("extractManyWithSummarize", () => {
  it("keeps the failures and returns the successes", async () => {
    h.fetchLinkContent.mockImplementation((url: string) =>
      url === "https://good.com"
        ? Promise.resolve(extracted({ url }))
        : Promise.resolve(extracted({ url, content: "" })),
    );

    const outcomes = await extractManyWithSummarize([
      "https://good.com",
      "https://bad.com",
    ]);

    expect(outcomes[0]).toMatchObject({ url: "https://good.com", ok: true });
    expect(outcomes[1]).toMatchObject({ url: "https://bad.com", ok: false });
    expect((outcomes[1] as { error: unknown }).error).toBeInstanceOf(
      ContentTooShortError,
    );
  });

  it("returns an empty list for an empty batch", async () => {
    await expect(extractManyWithSummarize([])).resolves.toEqual([]);
    expect(h.fetchLinkContent).not.toHaveBeenCalled();
  });
});

describe("extractWithSummarize — binary payloads", () => {
  it("translates an asset-like rejection into NotExtractableError", async () => {
    h.fetchLinkContent.mockRejectedValue(
      new AssetLikeHtmlFetchError("content-type", "application/pdf"),
    );

    const error = await extractWithSummarize(
      "https://example.com/paper.pdf",
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(NotExtractableError);
    expect((error as NotExtractableError).reason).toBe("content-type");
    expect((error as NotExtractableError).url).toBe(
      "https://example.com/paper.pdf",
    );
  });

  it("preserves the reason for a signature sniffed payload", async () => {
    h.fetchLinkContent.mockRejectedValue(
      new AssetLikeHtmlFetchError("binary-payload"),
    );

    const error = await extractWithSummarize(
      "https://example.com/dl?id=9",
    ).catch((caught: unknown) => caught);

    expect((error as NotExtractableError).reason).toBe("binary-payload");
  });

  it("does not swallow unrelated failures", async () => {
    const failure = new TypeError("fetch failed");
    h.fetchLinkContent.mockRejectedValue(failure);

    await expect(extractWithSummarize("https://x.com")).rejects.toBe(failure);
  });

  it("counts a binary payload as a routing signal, not a warning", async () => {
    h.fetchLinkContent.mockRejectedValue(
      new AssetLikeHtmlFetchError("content-type", "image/png"),
    );

    const outcomes = await extractManyWithSummarize(["https://x.com/a.png"]);

    expect(outcomes[0]).toMatchObject({
      url: "https://x.com/a.png",
      ok: false,
    });
    expect((outcomes[0] as { error: unknown }).error).toBeInstanceOf(
      NotExtractableError,
    );
    // Binary is expected traffic; only real faults deserve a warning.
    expect(libLog.warn).not.toHaveBeenCalled();
    expect(libLog.debug).toHaveBeenCalled();
  });
});

describe("extractWithSummarize — deadline", () => {
  it("waits as long as it likes when no deadline is configured", async () => {
    h.fetchLinkContent.mockResolvedValue(extracted());

    const result = await extractWithSummarize("https://example.com");

    expect(result.characters).toBe(500);
  });

  it("returns the body when it settles inside the deadline", async () => {
    h.fetchLinkContent.mockResolvedValue(extracted());

    const result = await extractWithSummarize("https://example.com", {
      deadlineMs: 5_000,
    });

    expect(result.characters).toBe(500);
  });

  it("throws ExtractionDeadlineError when the extraction overruns", async () => {
    // Never resolves: the point is that we stop waiting for it.
    h.fetchLinkContent.mockReturnValue(new Promise(() => undefined));

    await expect(
      extractWithSummarize("https://example.com/slow", {
        deadlineMs: 10,
      }),
    ).rejects.toBeInstanceOf(ExtractionDeadlineError);
  });

  it("reports the url and the budget that was blown", async () => {
    h.fetchLinkContent.mockReturnValue(new Promise(() => undefined));

    await expect(
      extractWithSummarize("https://example.com/slow", {
        deadlineMs: 10,
      }),
    ).rejects.toMatchObject({
      url: "https://example.com/slow",
      deadlineMs: 10,
    });
  });

  it("does not report a deadline as a non-extractable payload", async () => {
    // The distinction drives routing: a timeout must reach the normal browser
    // config, not the PDF strategy.
    h.fetchLinkContent.mockReturnValue(new Promise(() => undefined));

    const error = await extractWithSummarize("https://example.com", {
      deadlineMs: 10,
    }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ExtractionDeadlineError);
    expect(error).not.toBeInstanceOf(NotExtractableError);
  });

  it("survives the abandoned promise rejecting after the deadline", async () => {
    let rejectLate: (reason: Error) => void = () => undefined;
    h.fetchLinkContent.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectLate = reject;
      }),
    );

    await expect(
      extractWithSummarize("https://example.com", { deadlineMs: 10 }),
    ).rejects.toBeInstanceOf(ExtractionDeadlineError);

    // The extraction keeps running after we stop waiting. If its later
    // rejection were unhandled it would take the worker down.
    rejectLate(new Error("late failure"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("still translates a binary payload when a deadline is set", async () => {
    h.fetchLinkContent.mockRejectedValue(
      new AssetLikeHtmlFetchError("content-type", "application/pdf"),
    );

    await expect(
      extractWithSummarize("https://example.com/x.pdf", {
        deadlineMs: 5_000,
      }),
    ).rejects.toBeInstanceOf(NotExtractableError);
  });

  it("passes the deadline on through the batch helper", async () => {
    h.fetchLinkContent.mockReturnValue(new Promise(() => undefined));

    const outcomes = await extractManyWithSummarize(["https://example.com/a"], {
      deadlineMs: 10,
    });

    expect(outcomes[0]).toMatchObject({ ok: false });
    expect(!outcomes[0]?.ok && outcomes[0].error).toBeInstanceOf(
      ExtractionDeadlineError,
    );
  });
});

describe("extractWithSummarize — direct media and non-HTML text routing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defaults mediaTranscript to prefer for direct audio/video and Loom URLs", async () => {
    const mediaUrls = [
      "https://cdn.example.com/episodes/ep1.mp3",
      "https://cdn.example.com/videos/demo.mp4?token=abc",
      "https://cdn.example.com/audio/clip.wav",
      "https://cdn.example.com/live/stream.m3u8",
      "https://www.loom.com/share/1234567890abcdef1234567890abcdef",
    ];

    for (const mediaUrl of mediaUrls) {
      h.fetchLinkContent.mockReset();
      h.fetchLinkContent.mockResolvedValue(
        extracted({
          url: mediaUrl,
          content: "Transcript:\n" + "spoken words ".repeat(15),
          transcriptSource: "yt-dlp",
        }),
      );

      await extractWithSummarize(mediaUrl);

      const [, callOpts] = h.fetchLinkContent.mock.calls[0] as [
        string,
        Record<string, unknown>,
      ];
      expect(callOpts.mediaTranscript).toBe("prefer");
    }
  });

  it("keeps mediaTranscript auto for normal HTML pages and respects per-call overrides", async () => {
    h.fetchLinkContent.mockResolvedValue(extracted());

    await extractWithSummarize("https://example.com/blog/post");
    expect(
      (h.fetchLinkContent.mock.calls[0]?.[1] as Record<string, unknown>)
        .mediaTranscript,
    ).toBe("auto");

    await extractWithSummarize("https://cdn.example.com/clip.mp3", {
      mediaTranscript: "auto",
      youtubeTranscript: "yt-dlp",
      transcriptTimestamps: true,
    });
    expect(h.fetchLinkContent.mock.calls[1]?.[1]).toMatchObject({
      mediaTranscript: "auto",
      youtubeTranscript: "yt-dlp",
      transcriptTimestamps: true,
    });

    // Explicit undefined in options must not wipe the resolved direct-media default.
    await extractWithSummarize("https://cdn.example.com/clip.mp4", {
      mediaTranscript: undefined,
    });
    expect(
      (h.fetchLinkContent.mock.calls[2]?.[1] as Record<string, unknown>)
        .mediaTranscript,
    ).toBe("prefer");
  });

  it("forwards global extractor media and transcript defaults from configuration", async () => {
    const env = await loadConfig({
      overrides: {
        extractor: {
          mediaTranscript: "prefer",
          youtubeTranscript: "web",
          transcriptTimestamps: true,
        },
      },
    });
    try {
      const mod = await import("../extractWithSummarize.js");
      h.fetchLinkContent.mockResolvedValue(extracted());

      await mod.extractWithSummarize("https://example.com/article");

      expect(h.fetchLinkContent.mock.calls[0]?.[1]).toMatchObject({
        mediaTranscript: "prefer",
        youtubeTranscript: "web",
        transcriptTimestamps: true,
      });
    } finally {
      await env.cleanup();
    }
  });

  it("falls back to direct text fetch on text/markdown, text/plain, and JSON rejections", async () => {
    const markdownBody =
      "# Riavzon AI Sitemap\n\n" +
      "- [Agents](https://ai.riavzon.com/agents) — `Agent<T>` runtime guide.\n".repeat(
        3,
      );
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(markdownBody, {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            openapi: "3.1.0",
            info: { title: "Riavzon AI", description: "a".repeat(100) },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
      );

    h.fetchLinkContent
      .mockRejectedValueOnce(
        new AssetLikeHtmlFetchError(
          "content-type",
          "text/markdown; charset=utf-8",
        ),
      )
      .mockRejectedValueOnce(
        new AssetLikeHtmlFetchError("content-type", "application/json"),
      );

    const mdResult = await extractWithSummarize(
      "https://ai.riavzon.com/sitemap.md",
    );
    expect(mdResult.title).toBe("Riavzon AI Sitemap");
    expect(mdResult.content).toBe(markdownBody.trim());
    expect(mdResult.fromTranscript).toBe(false);
    expect(mdResult.truncated).toBe(false);

    const jsonResult = await extractWithSummarize(
      "https://ai.riavzon.com/openapi.json",
    );
    expect(jsonResult.title).toBe("https://ai.riavzon.com/openapi.json");
    expect(JSON.parse(jsonResult.content)).toMatchObject({
      openapi: "3.1.0",
      info: { title: "Riavzon AI" },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("enforces minCharacters and maxTextBytes on the direct text fallback path", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response("short", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("x".repeat(200), {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );

    h.fetchLinkContent
      .mockRejectedValueOnce(
        new AssetLikeHtmlFetchError("content-type", "text/plain"),
      )
      .mockRejectedValueOnce(
        new AssetLikeHtmlFetchError("content-type", "text/plain"),
      );

    await expect(
      extractWithSummarize("https://example.com/tiny.txt", {
        minCharacters: 50,
      }),
    ).rejects.toBeInstanceOf(ContentTooShortError);

    const capped = await extractWithSummarize("https://example.com/big.txt", {
      minCharacters: 10,
      maxTextBytes: 40,
    });
    expect(capped.content).toBe("x".repeat(40));
    expect(capped.truncated).toBe(true);
  });

  it("never calls raw text fallback for binary MIME types, SVG, or attachments", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    for (const rejection of [
      new AssetLikeHtmlFetchError("content-type", "application/pdf"),
      new AssetLikeHtmlFetchError("content-type", "image/png"),
      new AssetLikeHtmlFetchError("content-type", "image/svg+xml"),
      new AssetLikeHtmlFetchError("content-type", "application/octet-stream"),
      new AssetLikeHtmlFetchError("content-disposition", "attachment"),
      new AssetLikeHtmlFetchError("binary-payload"),
    ]) {
      h.fetchLinkContent.mockRejectedValueOnce(rejection);
      await expect(
        extractWithSummarize("https://example.com/asset"),
      ).rejects.toBeInstanceOf(NotExtractableError);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("extractWithSummarize — cancellation (AbortSignal)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects immediately with RequestAbortedError when signal is pre-aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      extractWithSummarize("https://example.com/article", {
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(h.fetchLinkContent).not.toHaveBeenCalled();
  });

  it("does not leak signal into fetchLinkContent options", async () => {
    const controller = new AbortController();
    h.fetchLinkContent.mockResolvedValue(extracted());

    await extractWithSummarize("https://example.com/article", {
      signal: controller.signal,
    });

    const callOpts = h.fetchLinkContent.mock.calls[0]?.[1] as Record<
      string,
      unknown
    >;
    expect(callOpts).not.toHaveProperty("signal");
  });

  it("rejects immediately with RequestAbortedError when signal aborts mid-flight", async () => {
    const controller = new AbortController();
    let rejectLate: (reason: Error) => void = () => undefined;
    h.fetchLinkContent.mockImplementation(() => {
      queueMicrotask(() => {
        controller.abort();
      });
      return new Promise((_resolve, reject) => {
        rejectLate = reject;
      });
    });

    await expect(
      extractWithSummarize("https://example.com/slow", {
        signal: controller.signal,
        deadlineMs: 30_000,
      }),
    ).rejects.toBeInstanceOf(RequestAbortedError);

    // Late rejection from the abandoned fetch must not surface as unhandled.
    rejectLate(new Error("late failure"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("rethrows RequestAbortedError from extractManyWithSummarize instead of returning per-URL failures", async () => {
    const controller = new AbortController();
    h.fetchLinkContent.mockImplementation(async (url: string) => {
      if (url === "https://example.com/b") {
        controller.abort();
      }
      return await new Promise(() => undefined);
    });

    await expect(
      extractManyWithSummarize(
        ["https://example.com/a", "https://example.com/b"],
        { signal: controller.signal, deadlineMs: 30_000 },
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);
  });

  it("rejects extractManyWithSummarize immediately when signal is pre-aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      extractManyWithSummarize(["https://example.com/a"], {
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(h.fetchLinkContent).not.toHaveBeenCalled();
  });
});

describe("extractWithSummarize — embedded <track> hijack protection", () => {
  it("re-extracts and prefers the HTML article when an embedded audio <track> hijacks an article page", async () => {
    const lyrics = "Hail to the Chief we have chosen for the nation! ".repeat(
      4,
    );
    const article =
      "The president of the United States is the head of state and head of government of the United States. ".repeat(
        6,
      );

    h.fetchLinkContent
      .mockResolvedValueOnce(
        extracted({
          url: "https://en.wikipedia.org/wiki/President_of_the_United_States",
          title: "President of the United States",
          content: `Transcript:\n${lyrics}`,
          transcriptTimedText: null,
          transcriptSource: "embedded",
          transcriptWordCount: 36,
          transcriptMetadata: {
            provider: "embedded",
            trackUrl: "https://en.wikipedia.org/w/timedtext/hail.vtt",
          },
          diagnostics: {
            strategy: "html",
            embeddedVideo: { used: false },
          } as unknown as ExtractedLinkContent["diagnostics"],
        }),
      )
      .mockResolvedValueOnce(
        extracted({
          url: "https://en.wikipedia.org/wiki/President_of_the_United_States",
          title: "President of the United States",
          content: article,
          transcriptTimedText: null,
          transcriptSource: null,
          diagnostics: {
            strategy: "html",
          } as unknown as ExtractedLinkContent["diagnostics"],
        }),
      );

    const result = await extractWithSummarize(
      "https://en.wikipedia.org/wiki/President_of_the_United_States",
    );

    expect(h.fetchLinkContent).toHaveBeenCalledTimes(2);
    expect(result.fromTranscript).toBe(false);
    expect(result.transcriptSource).toBeNull();
    expect(result.content).toBe(article.trim());
  });

  it("preserves embedded captions on video-only pages with minimal HTML chrome", async () => {
    const captions =
      "Welcome to this keynote demonstration covering distributed systems architecture and fault tolerance. ".repeat(
        4,
      );

    h.fetchLinkContent
      .mockResolvedValueOnce(
        extracted({
          url: "https://video.example.com/talk",
          title: "Keynote Talk",
          content: `Transcript:\n${captions}`,
          transcriptTimedText: null,
          transcriptSource: "embedded",
          transcriptWordCount: 52,
          transcriptMetadata: {
            provider: "embedded",
            trackUrl: "https://video.example.com/captions.vtt",
          },
          diagnostics: {
            strategy: "html",
            embeddedVideo: { used: false },
          } as unknown as ExtractedLinkContent["diagnostics"],
        }),
      )
      .mockResolvedValueOnce(
        extracted({
          url: "https://video.example.com/talk",
          title: "Keynote Talk",
          content: "Watch video player",
          transcriptTimedText: null,
          transcriptSource: null,
          diagnostics: {
            strategy: "html",
          } as unknown as ExtractedLinkContent["diagnostics"],
        }),
      );

    const result = await extractWithSummarize("https://video.example.com/talk");

    expect(h.fetchLinkContent).toHaveBeenCalledTimes(2);
    expect(result.fromTranscript).toBe(true);
    expect(result.transcriptSource).toBe("embedded");
    expect(result.content).toBe(`Transcript:\n${captions}`.trim());
  });

  it("skips re-extraction when mediaTranscript is explicitly set to prefer", async () => {
    const lyrics = "Hail to the Chief we have chosen for the nation! ".repeat(
      4,
    );

    h.fetchLinkContent.mockResolvedValueOnce(
      extracted({
        url: "https://example.com/anthem",
        content: `Transcript:\n${lyrics}`,
        transcriptTimedText: null,
        transcriptSource: "embedded",
        transcriptMetadata: {
          trackUrl: "https://example.com/hail.vtt",
        },
        diagnostics: {
          strategy: "html",
          embeddedVideo: { used: false },
        } as unknown as ExtractedLinkContent["diagnostics"],
      }),
    );

    const result = await extractWithSummarize("https://example.com/anthem", {
      mediaTranscript: "prefer",
    });

    expect(h.fetchLinkContent).toHaveBeenCalledTimes(1);
    expect(result.fromTranscript).toBe(true);
    expect(result.content).toBe(`Transcript:\n${lyrics}`.trim());
  });

  it("skips re-extraction when an embedded video platform handled the page", async () => {
    const transcript = "Full embedded YouTube video transcript body. ".repeat(
      5,
    );

    h.fetchLinkContent.mockResolvedValueOnce(
      extracted({
        url: "https://example.com/embedded-yt",
        content: `Transcript:\n${transcript}`,
        transcriptTimedText: null,
        transcriptSource: "embedded",
        transcriptMetadata: {
          trackUrl: "https://example.com/sub.vtt",
        },
        diagnostics: {
          strategy: "html",
          embeddedVideo: { used: true },
        } as unknown as ExtractedLinkContent["diagnostics"],
      }),
    );

    const result = await extractWithSummarize(
      "https://example.com/embedded-yt",
    );

    expect(h.fetchLinkContent).toHaveBeenCalledTimes(1);
    expect(result.fromTranscript).toBe(true);
  });

  it("falls back to the embedded transcript if the article re-extraction fails", async () => {
    const captions = "Embedded captions text that clears the floor. ".repeat(4);

    h.fetchLinkContent
      .mockResolvedValueOnce(
        extracted({
          url: "https://example.com/flaky",
          content: `Transcript:\n${captions}`,
          transcriptTimedText: null,
          transcriptSource: "embedded",
          transcriptMetadata: {
            trackUrl: "https://example.com/flaky.vtt",
          },
          diagnostics: {
            strategy: "html",
          } as unknown as ExtractedLinkContent["diagnostics"],
        }),
      )
      .mockRejectedValueOnce(new Error("transient network error"));

    const result = await extractWithSummarize("https://example.com/flaky");

    expect(h.fetchLinkContent).toHaveBeenCalledTimes(2);
    expect(result.fromTranscript).toBe(true);
    expect(result.content).toBe(`Transcript:\n${captions}`.trim());
  });
});

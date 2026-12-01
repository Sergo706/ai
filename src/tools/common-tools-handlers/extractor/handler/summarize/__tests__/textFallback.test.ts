import { describe, expect, it, vi } from "vitest";
import { RequestAbortedError } from "../../../../../execution/errors.js";
import {
  extractAssetErrorContentType,
  extractMarkdownTitle,
  fetchRawTextContent,
  isExtractableTextContentType,
  looksLikeBinaryBytes,
  normalizeMimeType,
} from "../textFallback";
import {
  ExtractionDeadlineError,
  NotExtractableError,
} from "../summarizeErrors.js";

function streamResponse(
  chunks: Uint8Array[],
  init: {
    status?: number;
    headers?: Record<string, string>;
    url?: string;
  } = {},
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  const response = new Response(stream, {
    status: init.status ?? 200,
    headers: init.headers,
  });
  if (init.url) {
    Object.defineProperty(response, "url", { value: init.url });
  }
  return response;
}

describe("extractAssetErrorContentType", () => {
  it("extracts the raw content-type detail from summarize-core errors", () => {
    const err = new Error(
      "Unsupported content-type for HTML document fetch: text/markdown; charset=utf-8",
    );
    expect(extractAssetErrorContentType(err)).toBe(
      "text/markdown; charset=utf-8",
    );
  });

  it("returns null when the content-type detail is missing or unrelated", () => {
    expect(
      extractAssetErrorContentType(
        new Error("Unsupported content-type for HTML document fetch: missing"),
      ),
    ).toBeNull();
    expect(
      extractAssetErrorContentType(
        new Error("Unsupported content-type for HTML document fetch:   "),
      ),
    ).toBeNull();
    expect(
      extractAssetErrorContentType(
        new Error("Unsupported binary payload for HTML document fetch"),
      ),
    ).toBeNull();
  });
});

describe("normalizeMimeType & isExtractableTextContentType", () => {
  it("strips parameters, trims, and lowercases MIME types", () => {
    expect(normalizeMimeType("  TEXT/MARKDOWN ; charset=UTF-8 ")).toBe(
      "text/markdown",
    );
    expect(normalizeMimeType("")).toBeNull();
    expect(normalizeMimeType("  ; charset=utf-8")).toBeNull();
    expect(normalizeMimeType(null)).toBeNull();
    expect(normalizeMimeType(undefined)).toBeNull();
  });

  it("allows text/* and structured text application/* MIME types", () => {
    const allowed = [
      "text/plain",
      "text/plain; charset=utf-8",
      "text/markdown; charset=utf-8",
      "text/x-markdown",
      "text/csv",
      "text/yaml",
      "application/json",
      "application/linkset+json; charset=utf-8",
      "application/ld+json",
      "application/problem+json",
      "application/rdf+xml",
      "application/xml",
      "application/yaml",
      "application/x-yaml",
      "application/toml",
      "application/javascript",
      "application/graphql",
      "application/ndjson",
    ];
    for (const mime of allowed) {
      expect(isExtractableTextContentType(mime)).toBe(true);
    }
  });

  it("rejects binary, image, audio, video, and missing MIME types", () => {
    const rejected = [
      "application/pdf",
      "application/octet-stream",
      "application/zip",
      "image/png",
      "image/jpeg",
      "image/svg+xml",
      "image/x-icon",
      "audio/mpeg",
      "video/mp4",
      "font/woff2",
      "",
      null,
      undefined,
    ];
    for (const mime of rejected) {
      expect(isExtractableTextContentType(mime)).toBe(false);
    }
  });
});

describe("looksLikeBinaryBytes", () => {
  it("returns false for empty payloads and plain UTF-8 text", () => {
    expect(looksLikeBinaryBytes(new Uint8Array(0))).toBe(false);
    expect(
      looksLikeBinaryBytes(
        new TextEncoder().encode("# Title\n\nPlain text with tabs\tand café."),
      ),
    ).toBe(false);
  });

  it("detects binary magic signatures including BOM/whitespace prefixes", () => {
    const cases: Uint8Array[] = [
      new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]), // %PDF-1.7
      new Uint8Array([
        0xef, 0xbb, 0xbf, 0x20, 0x0a, 0x25, 0x50, 0x44, 0x46, 0x2d,
      ]), // BOM + ws + %PDF
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), // PNG
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), // JPEG
      new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), // GIF89a
      new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), // ZIP
      new Uint8Array([0x1f, 0x8b, 0x08, 0x00]), // GZIP
      new Uint8Array([0x7f, 0x45, 0x4c, 0x46]), // ELF
      new Uint8Array([0x49, 0x44, 0x33, 0x04]), // MP3 ID3
      new Uint8Array([0x4f, 0x67, 0x67, 0x53]), // OGG
      new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]), // MP4 ftyp
      new Uint8Array([
        0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
      ]), // WEBP
    ];
    for (const payload of cases) {
      expect(looksLikeBinaryBytes(payload)).toBe(true);
    }
  });

  it("detects embedded NUL bytes and dense control-byte payloads", () => {
    expect(
      looksLikeBinaryBytes(new Uint8Array([0x68, 0x65, 0x6c, 0x00, 0x6f])),
    ).toBe(true);

    // 20% non-whitespace control bytes (> 10% threshold)
    const denseControl = new Uint8Array(20).fill(0x61);
    denseControl[0] = 0x01;
    denseControl[1] = 0x02;
    denseControl[2] = 0x0e;
    denseControl[3] = 0x1f;
    expect(looksLikeBinaryBytes(denseControl)).toBe(true);
  });
});

describe("extractMarkdownTitle", () => {
  it("extracts quoted or unquoted title from YAML frontmatter", () => {
    expect(
      extractMarkdownTitle('---\ntitle: "Agents Guide"\ndescription: x\n---\n'),
    ).toBe("Agents Guide");
    expect(
      extractMarkdownTitle("---\ntitle: 'Single Quoted'\n---\n# Ignored"),
    ).toBe("Single Quoted");
    expect(extractMarkdownTitle("\uFEFF---\ntitle: Plain Title\n---\n")).toBe(
      "Plain Title",
    );
  });

  it("falls back to the first ATX H1 heading after optional frontmatter", () => {
    expect(
      extractMarkdownTitle(
        "---\ndescription: no title\n---\n\n# Real Heading ##\nBody",
      ),
    ).toBe("Real Heading");
    expect(extractMarkdownTitle("\n\n# Top Heading\n\nBody")).toBe(
      "Top Heading",
    );
  });

  it("returns null when the first non-empty line is not an H1", () => {
    expect(extractMarkdownTitle("## Subheading\n# Later")).toBeNull();
    expect(extractMarkdownTitle("Just a paragraph\n# Later")).toBeNull();
    expect(extractMarkdownTitle("   \n  ")).toBeNull();
  });
});

describe("fetchRawTextContent", () => {
  const baseOptions = {
    timeoutMs: 5_000,
    deadlineMs: 0,
    startedAtMs: Date.now(),
    maxTextBytes: 1024 * 1024,
    maxCharacters: Number.POSITIVE_INFINITY,
    cacheMode: "default" as const,
    format: "markdown" as const,
  };

  it("fetches Markdown directly, preserves raw syntax, and extracts the title", async () => {
    const md =
      "\uFEFF# Sitemap\n\nGenerics like `Agent<T>` and <https://example.com> survive intact.";
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([new TextEncoder().encode(md)], {
        headers: { "content-type": "text/markdown; charset=utf-8" },
        url: "https://docs.example.com/sitemap.md",
      }),
    );

    const result = await fetchRawTextContent(
      "https://docs.example.com/sitemap.md",
      { ...baseOptions, fetchImpl },
    );

    expect(result.url).toBe("https://docs.example.com/sitemap.md");
    expect(result.title).toBe("Sitemap");
    expect(result.content).toBe(md.slice(1));
    expect(result.truncated).toBe(false);
    expect(result.wordCount).toBe(9);
    expect(result.diagnostics.markdown.used).toBe(true);
    expect(result.diagnostics.markdown.notes).toBe(
      "Direct text fetch (text/markdown)",
    );
  });

  it("does not treat comment lines in text/plain as a Markdown title", async () => {
    const robots = "# START robots\nUser-agent: *\nAllow: /\n";
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([new TextEncoder().encode(robots)], {
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    );

    const result = await fetchRawTextContent("https://example.com/robots.txt", {
      ...baseOptions,
      fetchImpl,
    });

    expect(result.title).toBeNull();
    expect(result.content).toBe(robots);
    expect(result.diagnostics.markdown.used).toBe(false);
  });

  it("handles charset decoding and falls back to utf-8 on unknown charset", async () => {
    // ISO-8859-1 byte 0xE9 decodes to "é"
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
    const fetchLatin1 = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([latin1], {
        headers: { "content-type": "text/plain; charset=iso-8859-1" },
      }),
    );

    const decoded = await fetchRawTextContent("https://example.com/latin.txt", {
      ...baseOptions,
      fetchImpl: fetchLatin1,
    });
    expect(decoded.content).toBe("café");

    const fetchInvalidCharset = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([new TextEncoder().encode("fallback text")], {
        headers: { "content-type": "text/plain; charset=not-a-real-charset" },
      }),
    );
    const fallback = await fetchRawTextContent("https://example.com/bad.txt", {
      ...baseOptions,
      fetchImpl: fetchInvalidCharset,
    });
    expect(fallback.content).toBe("fallback text");
  });

  it("caps streamed payloads at maxTextBytes and marks truncated", async () => {
    const chunkA = new TextEncoder().encode("0123456789");
    const chunkB = new TextEncoder().encode("abcdefghij");
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([chunkA, chunkB], {
        headers: { "content-type": "text/plain" },
      }),
    );

    const result = await fetchRawTextContent("https://example.com/big.txt", {
      ...baseOptions,
      maxTextBytes: 14,
      fetchImpl,
    });

    expect(result.content).toBe("0123456789abcd");
    expect(result.truncated).toBe(true);
    expect(result.totalCharacters).toBe(14);
  });

  it("streams multi-chunk text larger than the 4096-byte sniff window cleanly", async () => {
    const chunkA = new TextEncoder().encode("a".repeat(3000));
    const chunkB = new TextEncoder().encode("b".repeat(3000));
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([new Uint8Array(0), chunkA, chunkB], {
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    );

    const result = await fetchRawTextContent("https://example.com/long.txt", {
      ...baseOptions,
      fetchImpl,
    });

    expect(result.totalCharacters).toBe(6000);
    expect(result.truncated).toBe(false);
    expect(result.content.startsWith("aaa")).toBe(true);
    expect(result.content.endsWith("bbb")).toBe(true);
  });

  it("caps output at maxCharacters without splitting a surrogate pair", async () => {
    // "ab😀cd": indices 0='a', 1='b', 2..3='😀' (surrogate pair)
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([new TextEncoder().encode("ab😀cd")], {
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    );

    const result = await fetchRawTextContent("https://example.com/emoji.txt", {
      ...baseOptions,
      maxCharacters: 3,
      fetchImpl,
    });

    expect(result.content).toBe("ab");
    expect(result.truncated).toBe(true);
  });

  it("rejects non-2xx HTTP responses, attachments, and non-text content-types", async () => {
    const notFound = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("missing", { status: 404 }));
    await expect(
      fetchRawTextContent("https://example.com/404.txt", {
        ...baseOptions,
        fetchImpl: notFound,
      }),
    ).rejects.toThrow("HTTP 404");

    const attachment = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([new TextEncoder().encode("hello")], {
        headers: {
          "content-type": "text/plain",
          "content-disposition": 'attachment; filename="dump.txt"',
        },
      }),
    );
    await expect(
      fetchRawTextContent("https://example.com/dump.txt", {
        ...baseOptions,
        fetchImpl: attachment,
      }),
    ).rejects.toMatchObject({
      name: "NotExtractableError",
      reason: "content-disposition",
    });

    const binaryMime = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([new Uint8Array([1, 2, 3])], {
        headers: { "content-type": "application/pdf" },
      }),
    );
    await expect(
      fetchRawTextContent("https://example.com/doc.pdf", {
        ...baseOptions,
        fetchImpl: binaryMime,
      }),
    ).rejects.toMatchObject({
      name: "NotExtractableError",
      reason: "content-type",
    });
  });

  it("rejects mislabeled binary payloads during streaming and on tiny responses", async () => {
    const spoofedPdf = new Uint8Array(32).fill(0x20);
    spoofedPdf.set([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37], 0);
    const fetchLarge = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([spoofedPdf], {
        headers: { "content-type": "text/plain" },
      }),
    );
    await expect(
      fetchRawTextContent("https://example.com/spoof.txt", {
        ...baseOptions,
        fetchImpl: fetchLarge,
      }),
    ).rejects.toBeInstanceOf(NotExtractableError);

    const tinyBinary = new Uint8Array([0x41, 0x00, 0x42]);
    const fetchTiny = vi.fn<typeof fetch>().mockResolvedValue(
      streamResponse([tinyBinary], {
        headers: { "content-type": "text/plain" },
      }),
    );
    await expect(
      fetchRawTextContent("https://example.com/tiny.txt", {
        ...baseOptions,
        fetchImpl: fetchTiny,
      }),
    ).rejects.toMatchObject({
      name: "NotExtractableError",
      reason: "binary-payload",
    });
  });

  it("handles body-less responses via arrayBuffer fallback", async () => {
    const fakeResponse = {
      ok: true,
      status: 200,
      url: "https://example.com/no-stream.txt",
      headers: new Headers({ "content-type": "text/plain" }),
      body: null,
      arrayBuffer: async () => new TextEncoder().encode("abcdef").buffer,
    } as unknown as Response;

    const full = await fetchRawTextContent(
      "https://example.com/no-stream.txt",
      {
        ...baseOptions,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(fakeResponse),
      },
    );
    expect(full.content).toBe("abcdef");
    expect(full.truncated).toBe(false);

    const capped = await fetchRawTextContent(
      "https://example.com/no-stream.txt",
      {
        ...baseOptions,
        maxTextBytes: 4,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(fakeResponse),
      },
    );
    expect(capped.content).toBe("abcd");
    expect(capped.truncated).toBe(true);

    const binaryFake = {
      ok: true,
      status: 200,
      url: "https://example.com/bin.txt",
      headers: new Headers({ "content-type": "text/plain" }),
      body: null,
      arrayBuffer: async () =>
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).buffer,
    } as unknown as Response;
    await expect(
      fetchRawTextContent("https://example.com/bin.txt", {
        ...baseOptions,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(binaryFake),
      }),
    ).rejects.toMatchObject({
      name: "NotExtractableError",
      reason: "binary-payload",
    });
  });

  it("enforces exhausted deadlines, in-flight deadlines, and HTTP timeouts", async () => {
    await expect(
      fetchRawTextContent("https://example.com/late.txt", {
        ...baseOptions,
        deadlineMs: 50,
        startedAtMs: Date.now() - 100,
        fetchImpl: vi.fn<typeof fetch>(),
      }),
    ).rejects.toBeInstanceOf(ExtractionDeadlineError);

    const neverFetch = vi.fn<typeof fetch>().mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    );

    await expect(
      fetchRawTextContent("https://example.com/slow-deadline.txt", {
        ...baseOptions,
        timeoutMs: 5_000,
        deadlineMs: 15,
        startedAtMs: Date.now(),
        fetchImpl: neverFetch,
      }),
    ).rejects.toBeInstanceOf(ExtractionDeadlineError);

    await expect(
      fetchRawTextContent("https://example.com/slow-timeout.txt", {
        ...baseOptions,
        timeoutMs: 15,
        deadlineMs: 0,
        startedAtMs: Date.now(),
        fetchImpl: neverFetch,
      }),
    ).rejects.toThrow("timed out after 15ms");
  });

  it("rejects immediately with RequestAbortedError when signal is pre-aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn<typeof fetch>();

    await expect(
      fetchRawTextContent("https://example.com/aborted.txt", {
        ...baseOptions,
        signal: controller.signal,
        fetchImpl,
      }),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("cancels an in-flight fetch and rejects with RequestAbortedError when signal aborts", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      seenSignal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    });

    const pending = fetchRawTextContent("https://example.com/inflight.txt", {
      ...baseOptions,
      timeoutMs: 10_000,
      signal: controller.signal,
      fetchImpl,
    });
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(RequestAbortedError);
    expect(seenSignal?.aborted).toBe(true);
  });

  it("cancels a streaming body read and rejects with RequestAbortedError when signal aborts mid-stream", async () => {
    const controller = new AbortController();
    let cancelled = false;
    let firstChunkSent = false;

    const stream = new ReadableStream<Uint8Array>({
      pull(streamController) {
        if (!firstChunkSent) {
          firstChunkSent = true;
          streamController.enqueue(new TextEncoder().encode("first chunk\n"));
          queueMicrotask(() => {
            controller.abort();
          });
        }
      },
      cancel() {
        cancelled = true;
      },
    });

    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    );

    await expect(
      fetchRawTextContent("https://example.com/streaming.txt", {
        ...baseOptions,
        timeoutMs: 10_000,
        signal: controller.signal,
        fetchImpl,
      }),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(cancelled).toBe(true);
  });
});

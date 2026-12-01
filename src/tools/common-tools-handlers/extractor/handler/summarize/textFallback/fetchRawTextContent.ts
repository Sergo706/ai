import type {
  CacheMode,
  ExtractedLinkContent,
  FetchLinkContentOptions,
} from "@steipete/summarize-core/content";
import {
  RequestAbortedError,
  throwIfAborted,
} from "../../../../../execution/errors";
import {
  ExtractionDeadlineError,
  NotExtractableError,
} from "../summarizeErrors";
import {
  createTextDecoder,
  isExtractableTextContentType,
  isMarkdownMime,
  normalizeMimeType,
  parseCharset,
} from "./contentType";
import { readBoundedTextBytes } from "./readBoundedText";
import {
  extractMarkdownTitle,
  sliceToMaxCharacters,
  stripUtf8Bom,
} from "./textProcessing";

const RAW_TEXT_REQUEST_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
  Accept:
    "text/markdown, text/plain, application/json, text/*;q=0.9, */*;q=0.5",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
  Pragma: "no-cache",
};

export interface RawTextFetchOptions {
  timeoutMs: number;
  deadlineMs: number;
  startedAtMs: number;
  maxTextBytes: number;
  maxCharacters: number;
  cacheMode: CacheMode;
  format: NonNullable<FetchLinkContentOptions["format"]>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function fetchRawTextContent(
  url: string,
  options: RawTextFetchOptions,
): Promise<ExtractedLinkContent> {
  const {
    timeoutMs,
    deadlineMs,
    startedAtMs,
    maxTextBytes,
    maxCharacters,
    cacheMode,
    format,
    signal,
    fetchImpl = globalThis.fetch,
  } = options;

  throwIfAborted(signal);

  const remainingDeadlineMs =
    deadlineMs > 0 ? deadlineMs - (Date.now() - startedAtMs) : Infinity;

  if (deadlineMs > 0 && remainingDeadlineMs <= 0) {
    throw new ExtractionDeadlineError(url, deadlineMs);
  }

  const deadlineTighter = deadlineMs > 0 && remainingDeadlineMs <= timeoutMs;
  const effectiveTimeoutMs = Math.max(
    1,
    deadlineTighter ? remainingDeadlineMs : timeoutMs,
  );

  const controller = new AbortController();
  const abortState: { reason: "aborted" | "deadline" | "timeout" | null } = {
    reason: null,
  };
  const onCallerAbort = () => {
    abortState.reason ??= "aborted";
    controller.abort();
  };
  signal?.addEventListener("abort", onCallerAbort, { once: true });

  const timer = setTimeout(() => {
    abortState.reason ??= deadlineTighter ? "deadline" : "timeout";
    controller.abort();
  }, effectiveTimeoutMs);

  let response: Response;
  let bytes: Uint8Array;
  let byteTruncated: boolean;
  let responseContentType: string | null;

  try {
    response = await fetchImpl(url, {
      headers: RAW_TEXT_REQUEST_HEADERS,
      redirect: "follow",
      signal: controller.signal,
    });

    if (!response.ok) {
      void response.body?.cancel();
      throw new Error(
        `Failed to fetch text document for ${url} (HTTP ${response.status.toString()})`,
      );
    }

    const disposition = response.headers.get("content-disposition");
    if (disposition && /\battachment\b/i.test(disposition)) {
      void response.body?.cancel();
      throw new NotExtractableError(url, "content-disposition");
    }

    responseContentType = response.headers.get("content-type");
    if (!isExtractableTextContentType(responseContentType)) {
      void response.body?.cancel();
      throw new NotExtractableError(url, "content-type");
    }

    const readResult = await readBoundedTextBytes(
      response,
      url,
      maxTextBytes,
      controller.signal,
    );
    bytes = readResult.bytes;
    byteTruncated = readResult.truncated;
    throwIfAborted(signal);
  } catch (error: unknown) {
    if (abortState.reason === "aborted" || signal?.aborted) {
      throw new RequestAbortedError();
    }
    if (abortState.reason === "deadline") {
      throw new ExtractionDeadlineError(url, deadlineMs);
    }
    if (abortState.reason === "timeout") {
      throw new Error(
        `Fetching text document for ${url} timed out after ${timeoutMs.toString()}ms`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
  }

  const decoded = createTextDecoder(parseCharset(responseContentType)).decode(
    bytes,
  );
  const normalizedText = stripUtf8Bom(decoded);
  const responseMime = normalizeMimeType(responseContentType) ?? "text/plain";
  const finalUrl = response.url.length > 0 ? response.url : url;
  const title = isMarkdownMime(responseMime)
    ? extractMarkdownTitle(normalizedText)
    : null;
  const { content, truncated: charTruncated } = sliceToMaxCharacters(
    normalizedText,
    maxCharacters,
  );
  const trimmed = content.trim();
  const wordCount = trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;

  return {
    url: finalUrl,
    title,
    description: null,
    siteName: null,
    content,
    truncated: byteTruncated || charTruncated,
    totalCharacters: content.length,
    wordCount,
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
    diagnostics: {
      strategy: "html",
      firecrawl: {
        attempted: false,
        used: false,
        cacheMode,
        cacheStatus: "unknown",
        notes: null,
      },
      markdown: {
        requested: format === "markdown",
        used: isMarkdownMime(responseMime),
        provider: null,
        notes: `Direct text fetch (${responseMime})`,
      },
      transcript: {
        cacheMode,
        cacheStatus: "unknown",
        textProvided: false,
        provider: null,
        attemptedProviders: [],
        notes: null,
      },
    },
  };
}

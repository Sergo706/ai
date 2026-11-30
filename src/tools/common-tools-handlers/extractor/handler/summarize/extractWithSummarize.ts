import {
  ContentTooShortError,
  ExtractionDeadlineError,
  NotExtractableError,
} from "./summarizeErrors";
import {
  extractAssetErrorContentType,
  fetchRawTextContent,
  isExtractableTextContentType,
} from "./textFallback";
import type { ExtractOptions, SummarizeExtraction } from "./types";
import { summarizeClient } from "./client";
import { trimmedOr, trimmedOrNull, usableContent } from "./utils";
import { getConfiguration } from "../../../../../config/config";
import { loadPeer } from "../../../../../utils/loadPeerDepend";

type ContentPeer = typeof import("@steipete/summarize-core/content");

/**
 * Extract one URL.
 *
 * Tuning comes from `config.extractor`, so a consumer that never sets it still
 * gets the documented defaults rather than a hard failure. Call-site options
 * win over both, which keeps a one-off override from mutating global state.
 *
 * Non-HTML text payloads (Markdown, plain text, JSON, YAML, CSV, XML) are
 * fetched directly without HTML/Readability mangling. Direct media URLs
 * (`.mp3`, `.mp4`, `.wav`, `.m3u8`, etc.) and Loom links automatically default
 * `mediaTranscript` to `"prefer"` unless overridden.
 *
 * @throws {NotExtractableError} when the payload is binary or otherwise not
 * extractable — a PDF, image, archive, attachment download, or unsupported
 * media stream. The caller should route the URL to a layer that can parse it.
 * @throws {ContentTooShortError} when the page yields less than
 * `minCharacters` of text. Callers should treat that as "this layer found
 * nothing" and fall through to the next one.
 * @throws {ExtractionDeadlineError} when the URL ran past `deadlineMs`. The
 * caller should fall through to the next layer exactly as it does for a
 * too-short page — a slow page is not a binary one.
 */
export async function extractWithSummarize(
  url: string,
  options: ExtractOptions = {},
): Promise<SummarizeExtraction> {
  const { logger, extractor } = getConfiguration();
  const log = logger;

  const {
    minCharacters = extractor?.minContentCharacters ?? 80,
    deadlineMs = extractor?.deadlineMs ?? 0,
    maxTextBytes = extractor?.maxTextBytes ?? 10 * 1024 * 1024,
    ...fetchOptions
  } = options;

  const contentPeer = await loadPeer<ContentPeer>(
    "@steipete/summarize-core/content",
    "the extractor tool",
  );

  const timeoutMs = fetchOptions.timeoutMs ?? extractor?.timeoutMs ?? 120_000;
  const maxCharacters =
    fetchOptions.maxCharacters ??
    extractor?.maxCharacters ??
    Number.POSITIVE_INFINITY;

  const format = fetchOptions.format ?? "markdown";
  const cacheMode = fetchOptions.cacheMode ?? "default";

  const youtubeTranscript =
    fetchOptions.youtubeTranscript ?? extractor?.youtubeTranscript ?? "auto";

  const transcriptTimestamps =
    fetchOptions.transcriptTimestamps ??
    extractor?.transcriptTimestamps ??
    false;

  const mediaTranscript =
    fetchOptions.mediaTranscript ??
    extractor?.mediaTranscript ??
    (contentPeer.isDirectMediaUrl(url) || contentPeer.isLoomVideoUrl(url)
      ? "prefer"
      : "auto");

  const started = Date.now();
  const client = await summarizeClient();

  const pending = client.fetchLinkContent(url, {
    markdownMode: "readability",
    throwOnAssetLikeHtmlError: true,
    ...fetchOptions,
    timeoutMs,
    maxCharacters,
    format,
    youtubeTranscript,
    mediaTranscript,
    transcriptTimestamps,
  });
  void pending.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;

  const deadline =
    deadlineMs > 0
      ? new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new ExtractionDeadlineError(url, deadlineMs));
          }, deadlineMs);
        })
      : null;

  let extracted;
  try {
    try {
      extracted = await (deadline === null
        ? pending
        : Promise.race([pending, deadline]));
    } finally {
      clearTimeout(timer);
    }
  } catch (error: unknown) {
    if (error instanceof ExtractionDeadlineError) {
      log.warn(
        { url, deadlineMs },
        "[summarize] Extraction exceeded its deadline, handing off",
      );
      throw error;
    }
    if (contentPeer.isAssetLikeHtmlFetchError(error)) {
      const rejectedContentType =
        error.reason === "content-type"
          ? extractAssetErrorContentType(error)
          : null;

      if (isExtractableTextContentType(rejectedContentType)) {
        log.debug(
          { url, contentType: rejectedContentType },
          "[summarize] Non-HTML text payload detected, fetching raw text directly",
        );

        extracted = await fetchRawTextContent(url, {
          timeoutMs,
          deadlineMs,
          startedAtMs: started,
          maxTextBytes,
          maxCharacters,
          cacheMode,
          format,
        });
      } else {
        log.debug(
          { url, reason: error.reason },
          "[summarize] Payload is not extractable, handing off to the next layer",
        );
        throw new NotExtractableError(url, error.reason);
      }
    } else {
      throw error;
    }
  }

  const { text, fromTranscript } = usableContent(extracted);
  const characters = text.length;

  if (characters < minCharacters) {
    log.debug(
      {
        url,
        characters,
        minCharacters,
        truncated: extracted.truncated,
        video: extracted.video,
        transcriptSource: extracted.transcriptSource,
        diagnostics: extracted.diagnostics,
      },
      "[summarize] Extracted content is too short to use",
    );
    throw new ContentTooShortError(url, characters, minCharacters);
  }

  log.debug(
    {
      url,
      characters,
      fromTranscript,
      transcriptSource: extracted.transcriptSource,
      truncated: extracted.truncated,
      elapsedMs: Date.now() - started,
    },
    "[summarize] Extraction succeeded",
  );

  return {
    url: extracted.url,
    title: trimmedOr(extracted.title, url),
    content: text,
    description: trimmedOrNull(extracted.description),
    siteName: trimmedOrNull(extracted.siteName),
    wordCount: fromTranscript
      ? (extracted.transcriptWordCount ?? extracted.wordCount)
      : extracted.wordCount,
    truncated: extracted.truncated,
    characters,
    fromTranscript,
    transcriptSource: extracted.transcriptSource,
    videoUrl: extracted.video?.url ?? null,
    raw: extracted,
  };
}

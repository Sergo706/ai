import type {
  ExtractedLinkContent,
  FetchLinkContentOptions,
} from "@steipete/summarize-core/content";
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
import {
  type CachedHtmlResponse,
  runWithExtractionFetchContext,
} from "./fetch";
import {
  embeddedTrackHijackUrl,
  raceWithBudget,
  trimmedOr,
  trimmedOrNull,
  usableContent,
} from "./utils";
import { getConfiguration } from "../../../../../config/config";
import { loadPeer } from "../../../../../utils/loadPeerDepend";
import {
  RequestAbortedError,
  throwIfAborted,
} from "../../../../execution/errors";

type ContentPeer = typeof import("@steipete/summarize-core/content");

const ARTICLE_PREFERENCE_THRESHOLD = 200;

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
 * When an HTML article page embeds a decorative `<audio>` or `<video>` caption
 * `<track>` and `mediaTranscript` is not `"prefer"`, the extractor verifies
 * whether the page has a real article body so embedded captions do not replace
 * the article.
 *
 * @throws {RequestAbortedError} when `options.signal` is aborted.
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
    signal,
    ...fetchOptions
  } = options;

  throwIfAborted(signal);

  const contentPeer = await loadPeer<ContentPeer>(
    "@steipete/summarize-core/content",
    "the extractor tool",
  );
  throwIfAborted(signal);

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
  throwIfAborted(signal);

  const linkOptions: FetchLinkContentOptions = {
    markdownMode: "readability",
    throwOnAssetLikeHtmlError: true,
    ...fetchOptions,
    timeoutMs,
    maxCharacters,
    format,
    youtubeTranscript,
    mediaTranscript,
    transcriptTimestamps,
  };

  const htmlCache = new Map<string, CachedHtmlResponse>();

  let extracted: ExtractedLinkContent;
  try {
    const pending = runWithExtractionFetchContext({ signal, htmlCache }, () =>
      client.fetchLinkContent(url, linkOptions),
    );
    extracted = await raceWithBudget(pending, url, deadlineMs, started, signal);
  } catch (error: unknown) {
    if (error instanceof RequestAbortedError) {
      throw error;
    }
    throwIfAborted(signal);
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
          signal,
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

  throwIfAborted(signal);

  const hijackTrackUrl = embeddedTrackHijackUrl(extracted, mediaTranscript);
  const hasRemainingBudget =
    deadlineMs <= 0 || deadlineMs - (Date.now() - started) > 0;

  if (hijackTrackUrl !== null && hasRemainingBudget) {
    try {
      const articlePending = runWithExtractionFetchContext(
        { signal, htmlCache, blockedTrackUrl: hijackTrackUrl },
        () => client.fetchLinkContent(url, linkOptions),
      );
      const articleExtracted = await raceWithBudget(
        articlePending,
        url,
        deadlineMs,
        started,
        signal,
      );
      const articleText = usableContent(articleExtracted).text;
      const transcriptText = usableContent(extracted).text;
      const preferArticle =
        articleText.length >= minCharacters &&
        (articleText.length >= ARTICLE_PREFERENCE_THRESHOLD ||
          articleText.length >= transcriptText.length);

      if (preferArticle) {
        log.debug(
          {
            url,
            trackUrl: hijackTrackUrl,
            articleCharacters: articleText.length,
            transcriptCharacters: transcriptText.length,
          },
          "[summarize] Replaced embedded caption track with HTML article content",
        );
        extracted = articleExtracted;
      }
    } catch (error: unknown) {
      if (error instanceof RequestAbortedError) {
        throw error;
      }
      throwIfAborted(signal);
      log.debug(
        { url, trackUrl: hijackTrackUrl, err: error },
        "[summarize] Article re-extraction after embedded track failed, keeping transcript",
      );
    }
  }

  throwIfAborted(signal);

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

import { File } from "node:buffer";
import type { ImageDetail, ParsedFilePart } from "../types/MessageContent";
import {
  parseImagesToB64,
  type ImageInput,
  type ParseImagesOptions,
} from "../utils/imageTypeTob64";
import {
  parseAudioFiles,
  isWhisperConfigured,
  type ParseAudioOptions,
} from "../utils/parseAudioFiles/parseAudioFiles";
import { buffersToFiles } from "../utils/toFile";
import { parseDocuments, type ParseFileLimits } from "../utils/documentParser";
import { RequestAbortedError, throwIfAborted } from "../tools/execution/errors";
import { getConfiguration } from "~~/src/config";

export type { ImageDetail, ParsedFilePart } from "../types/MessageContent";

/** A source accepted for image and audio inputs: bytes, a file, a data URI, or a URL. */
export type MediaSource = ImageInput;

/**
 * A document or text file.
 *
 * Pass a `File` whenever you have one. Raw bytes need a name and a mime type
 * so the parser knows which reader to use.
 */
export type DocumentSource =
  | File
  | {
      /** Raw file bytes. */
      data: Buffer | Uint8Array;
      /** Filename used in the `<file>` wrapper. */
      name: string;
      /** MIME type used to pick the reader, e.g. `application/pdf`. */
      mimeType: string;
    };

/** An image input. */
export interface ImageFileInput {
  type: "image";
  source: MediaSource;
}

/** An audio input. */
export interface AudioFileInput {
  type: "audio";
  source: MediaSource;
  /**
   * Treat the clip as long-form and enable VAD chunking.
   *
   * @default false
   */
  isLongAudioFile?: boolean;
}

/** A document or text input. */
export interface DocumentFileInput {
  type: "document";
  source: DocumentSource;
}

/** One tagged input for {@link parseFiles}. */
export type FileInput = ImageFileInput | AudioFileInput | DocumentFileInput;

/** Options for {@link parseFiles}. */
export interface ParseFilesOptions {
  /** Limits for documents and text files. */
  documents?: ParseFileLimits;
  /**
   * Image parser options.
   *
   * `concurrency` falls back to the top-level
   * {@link ParseFilesOptions.concurrency} when omitted.
   */
  images?: ParseImagesOptions;
  /**
   * Audio parser options.
   *
   * `concurrency` falls back to the top-level
   * {@link ParseFilesOptions.concurrency} when omitted.
   */
  audio?: ParseAudioOptions;
  /**
   * Concurrency for the image and audio batches.
   *
   * When omitted, each parser uses its own default (10 images, 5 audio).
   */
  concurrency?: number;
  /**
   * Abort the parse between parser phases.
   *
   * The phase already running finishes before the abort is raised.
   */
  signal?: AbortSignal;
  /**
   * OpenAI `detail` hint attached to every image part.
   *
   * @default "auto"
   */
  imageDetail?: ImageDetail;
}

function toDocumentFile(source: DocumentSource): File {
  if (source instanceof File) return source;

  return buffersToFiles([source.data], source.mimeType, [source.name])[0];
}

function throwIfErrors(
  errors: readonly { filename: string; reason: string }[],
): void {
  if (errors.length === 0) return;

  const details = errors
    .map((error) => `${error.filename}: ${error.reason}`)
    .join("; ");
  throw new Error(
    `Failed to parse ${String(errors.length)} file(s): ${details}`,
  );
}

function escapeTagAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Parse mixed attachments into OpenAI chat content parts.
 *
 * Every input declares its `type`, which is what resolves the URL/string
 * ambiguity: the same `https://` string can be an image or an audio clip,
 * so tag it with `{ type: "image" }` or `{ type: "audio" }`.
 *
 * Parts are grouped in the returned array: documents and text files first,
 * then images, then audio transcripts. Add the user's text last:
 *
 * @param files - Tagged inputs, in any order.
 * @param options - Per-parser options, shared concurrency, and image detail.
 * @returns One content part per parsed file. Audio is omitted with a warning
 * when whisper.cpp is not configured.
 * @throws If a limit is exceeded or a parser reports an error.
 * @example
 * ```ts
 * const parts = await parseFiles(
 *   [
 *     { type: "document", source: reportFile },
 *     { type: "image", source: logoUrl },
 *     { type: "audio", source: callRecording, isLongAudioFile: true },
 *   ],
 *   { imageDetail: "high", concurrency: 3 },
 * );
 *
 * const content = [
 *   ...parts,
 *   { type: "text", text: `[USER MESSAGE]\n${message}` },
 * ];
 * ```
 */
export async function parseFiles(
  files: FileInput[],
  options: ParseFilesOptions = {},
): Promise<ParsedFilePart[]> {
  const log = getConfiguration().logger;
  throwIfAborted(options.signal);

  if (files.length === 0) return [];

  const documents = files.filter(
    (file): file is DocumentFileInput => file.type === "document",
  );
  const images = files.filter(
    (file): file is ImageFileInput => file.type === "image",
  );
  const audios = files.filter(
    (file): file is AudioFileInput => file.type === "audio",
  );

  log.debug(
    {
      documents: documents.length,
      images: images.length,
      audio: audios.length,
    },
    "Parsing attached files",
  );

  const parts: ParsedFilePart[] = [];
  const audioReady = audios.length > 0 && isWhisperConfigured();

  if (audios.length > 0 && !audioReady) {
    log.warn(
      { audio: audios.length },
      "whisper.cpp is not configured; skipping audio attachments",
    );
  }

  try {
    throwIfAborted(options.signal);

    if (documents.length > 0) {
      const parsed = await parseDocuments(
        documents.map((item) => toDocumentFile(item.source)),
        options.documents,
      );

      for (const document of parsed) {
        parts.push({
          type: "text",
          text: `<file name="${escapeTagAttribute(document.fileName)}">\n${document.content}\n</file>`,
        });
      }
    }

    throwIfAborted(options.signal);

    if (images.length > 0) {
      const { results, errors } = await parseImagesToB64(
        images.map((item) => item.source),
        {
          ...(options.images ?? {}),
          concurrency: options.images?.concurrency ?? options.concurrency,
        },
      );
      throwIfErrors(errors);

      const detail = options.imageDetail ?? "auto";
      for (const result of results) {
        parts.push({
          type: "image_url",
          image_url: { url: result.b64, detail },
        });
      }
    }

    throwIfAborted(options.signal);

    if (audioReady) {
      const audioResults = await parseAudioFiles(
        audios.map((item) => ({
          files: item.source,
          isLongAudioFile: item.isLongAudioFile ?? false,
        })),
        {
          ...(options.audio ?? {}),
          concurrency: options.audio?.concurrency ?? options.concurrency,
        },
      );

      try {
        throwIfErrors(audioResults.errors);

        for (const result of audioResults.results) {
          parts.push({
            type: "text",
            text: `<video_transcript name="${escapeTagAttribute(result.sourceName)}">\n${result.transcribe}\n</video_transcript>`,
          });
        }
      } finally {
        await audioResults.cleanup();
      }
    }

    throwIfAborted(options.signal);

    log.debug({ parts: parts.length }, "Parsed attached files");
    return parts;
  } catch (err) {
    if (!(err instanceof RequestAbortedError)) {
      log.error({ err }, "Failed to parse attached files");
    }

    throw err;
  }
}

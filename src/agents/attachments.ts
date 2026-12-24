import type { FileInput, ImageDetail } from "../chat/attachments";
import type { Logger } from "../config/configSchema";
import type { AllowedAudioMime } from "../utils/parseAudioFiles";
import type {
  AttachmentInput,
  AttachmentOptions,
  AudioAttachmentOptions,
  DocumentAttachmentOptions,
  ImageAttachmentOptions,
} from "./types";

const DEFAULT_MAX_FILES = 3;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_IMAGE_DETAIL: ImageDetail = "auto";

export interface ResolvedDocumentAttachmentOptions {
  enabled: boolean;
  maxFiles: number;
  maxBytes?: number;
  mimeTypes?: readonly string[];
  maxPdfPages?: number;
}

export interface ResolvedImageAttachmentOptions {
  enabled: boolean;
  maxFiles: number;
  maxBytes?: number;
  allowedMimes?: readonly string[];
  fetchRemoteUrls?: boolean;
  fetchTimeoutMs?: number;
  imageDetail: ImageDetail;
  concurrency?: number;
}

export interface ResolvedAudioAttachmentOptions {
  enabled: boolean;
  maxFiles: number;
  maxBytes?: number;
  allowedMimes?: readonly AllowedAudioMime[];
  fetchRemoteUrls?: boolean;
  fetchTimeoutMs?: number;
  concurrency?: number;
  isLongAudioFile: boolean;
}

export interface ResolvedAttachmentOptions {
  maxFiles: number;
  documents: ResolvedDocumentAttachmentOptions;
  images: ResolvedImageAttachmentOptions;
  audio: ResolvedAudioAttachmentOptions;
}

/**
 * Apply global defaults and per-parser overrides.
 *
 * Disabled parsers keep no parser-specific limits: their files are skipped
 * before any of those options would matter.
 */
export function resolveAttachmentOptions(
  options: AttachmentOptions | undefined,
): ResolvedAttachmentOptions {
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES;
  const globalMaxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const globalConcurrency = options?.concurrency;
  const globalImageDetail = options?.imageDetail ?? DEFAULT_IMAGE_DETAIL;

  const documents: DocumentAttachmentOptions = options?.documents ?? {
    enabled: true,
  };
  const images: ImageAttachmentOptions = options?.images ?? { enabled: true };
  const audio: AudioAttachmentOptions = options?.audio ?? { enabled: true };

  const resolvedDocuments: ResolvedDocumentAttachmentOptions = {
    enabled: documents.enabled,
    maxFiles,
  };

  if (documents.enabled) {
    resolvedDocuments.maxFiles = documents.maxFiles ?? maxFiles;
    resolvedDocuments.maxBytes = documents.maxBytes ?? globalMaxBytes;

    const mimeTypes = documents.mimeTypes ?? options?.mimeTypes;
    if (mimeTypes !== undefined) resolvedDocuments.mimeTypes = mimeTypes;

    const maxPdfPages = documents.maxPdfPages ?? options?.maxPdfPages;
    if (maxPdfPages !== undefined) resolvedDocuments.maxPdfPages = maxPdfPages;
  }

  const resolvedImages: ResolvedImageAttachmentOptions = {
    enabled: images.enabled,
    maxFiles,
    imageDetail: globalImageDetail,
  };

  if (images.enabled) {
    resolvedImages.maxFiles = images.maxFiles ?? maxFiles;
    resolvedImages.maxBytes = images.maxBytes ?? globalMaxBytes;
    if (images.allowedMimes !== undefined) {
      resolvedImages.allowedMimes = images.allowedMimes;
    }
    if (images.fetchRemoteUrls !== undefined) {
      resolvedImages.fetchRemoteUrls = images.fetchRemoteUrls;
    }
    if (images.fetchTimeoutMs !== undefined) {
      resolvedImages.fetchTimeoutMs = images.fetchTimeoutMs;
    }

    resolvedImages.imageDetail = images.imageDetail ?? globalImageDetail;

    const concurrency = images.concurrency ?? globalConcurrency;
    if (concurrency !== undefined) resolvedImages.concurrency = concurrency;
  }

  const resolvedAudio: ResolvedAudioAttachmentOptions = {
    enabled: audio.enabled,
    maxFiles,
    isLongAudioFile: false,
  };

  if (audio.enabled) {
    resolvedAudio.maxFiles = audio.maxFiles ?? maxFiles;
    resolvedAudio.maxBytes = audio.maxBytes ?? globalMaxBytes;
    if (audio.allowedMimes !== undefined) {
      resolvedAudio.allowedMimes = audio.allowedMimes;
    }
    if (audio.fetchRemoteUrls !== undefined) {
      resolvedAudio.fetchRemoteUrls = audio.fetchRemoteUrls;
    }
    if (audio.fetchTimeoutMs !== undefined) {
      resolvedAudio.fetchTimeoutMs = audio.fetchTimeoutMs;
    }

    const concurrency = audio.concurrency ?? globalConcurrency;
    if (concurrency !== undefined) resolvedAudio.concurrency = concurrency;

    resolvedAudio.isLongAudioFile = audio.isLongAudioFile ?? false;
  }

  return {
    maxFiles,
    documents: resolvedDocuments,
    images: resolvedImages,
    audio: resolvedAudio,
  };
}

function isFileInput(value: AttachmentInput): value is FileInput {
  return "source" in value;
}

function isMp4VideoMime(mimeType: string): boolean {
  return mimeType.split(";", 1)[0].trim().toLowerCase() === "video/mp4";
}

/** Infer a plain file's universal input kind from its MIME type. */
export function toFileInput(value: AttachmentInput): FileInput {
  if (isFileInput(value)) return value;

  if (value.type.startsWith("image/")) {
    return { type: "image", source: value };
  }
  if (value.type.startsWith("audio/") || isMp4VideoMime(value.type)) {
    return { type: "audio", source: value };
  }
  return { type: "document", source: value };
}

/**
 * Normalize plain files and tagged inputs, then drop kinds disabled by the
 * resolved config. One warning is logged per disabled kind.
 *
 * Audio inputs that do not set `isLongAudioFile` inherit the parser default.
 */
export function prepareAttachmentInputs(
  inputs: readonly AttachmentInput[] | undefined,
  options: ResolvedAttachmentOptions,
  log: Logger,
): FileInput[] {
  const normalized = (inputs ?? []).map(toFileInput);
  const enabled: Record<FileInput["type"], boolean> = {
    document: options.documents.enabled,
    image: options.images.enabled,
    audio: options.audio.enabled,
  };

  const allowed: FileInput[] = [];
  const skipped: Partial<Record<FileInput["type"], number>> = {};

  for (const input of normalized) {
    if (!enabled[input.type]) {
      skipped[input.type] = (skipped[input.type] ?? 0) + 1;
      continue;
    }

    if (input.type === "audio") {
      allowed.push({
        ...input,
        isLongAudioFile: input.isLongAudioFile ?? options.audio.isLongAudioFile,
      });
    } else {
      allowed.push(input);
    }
  }

  for (const [type, count] of Object.entries(skipped)) {
    log.warn({ type, count }, "Attachment type is disabled; skipping");
  }

  return allowed;
}

/**
 * Enforce the total and per-kind file caps.
 *
 * @throws If a cap is exceeded.
 */
export function assertAttachmentLimits(
  inputs: readonly FileInput[],
  options: ResolvedAttachmentOptions,
): void {
  if (inputs.length > options.maxFiles) {
    throw new Error(
      `At most ${String(options.maxFiles)} files can be attached`,
    );
  }

  const counts: Record<FileInput["type"], number> = {
    document: 0,
    image: 0,
    audio: 0,
  };

  for (const input of inputs) counts[input.type] += 1;

  if (counts.document > options.documents.maxFiles) {
    throw new Error(
      `At most ${String(options.documents.maxFiles)} document files can be attached`,
    );
  }
  if (counts.image > options.images.maxFiles) {
    throw new Error(
      `At most ${String(options.images.maxFiles)} image files can be attached`,
    );
  }
  if (counts.audio > options.audio.maxFiles) {
    throw new Error(
      `At most ${String(options.audio.maxFiles)} audio files can be attached`,
    );
  }
}

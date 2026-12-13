import { Buffer } from "node:buffer";
import type { Logger } from "../config/configSchema";
import type {
  McpAudioParserOptions,
  McpContentParserOptions,
  McpDocumentParserOptions,
  McpImageParserOptions,
} from "../types/mcp";
import { parseDocuments, type ParseFileLimits } from "../utils/documentParser";
import {
  parseImagesToB64,
  type ParseImagesOptions,
} from "../utils/imageTypeTob64";
import {
  isWhisperConfigured,
  parseAudioFiles,
  type ParseAudioOptions,
} from "../utils/parseAudioFiles/parseAudioFiles";
import { buffersToFiles } from "../utils/toFile";

export interface ResolvedMcpContentParsers {
  images: ParseImagesOptions | null;
  audio: ParseAudioOptions | null;
  documents: ParseFileLimits | null;
}

const NO_PARSERS: ResolvedMcpContentParsers = {
  images: null,
  audio: null,
  documents: null,
};

export function resolveContentParsers(
  config: McpContentParserOptions | undefined,
): ResolvedMcpContentParsers {
  if (config?.enabled === false) return NO_PARSERS;

  const images: McpImageParserOptions = config?.images ?? { enabled: true };
  const audio: McpAudioParserOptions = config?.audio ?? { enabled: true };
  const documents: McpDocumentParserOptions = config?.documents ?? {
    enabled: true,
  };

  return {
    images: images.enabled ? images : null,
    audio: audio.enabled ? audio : null,
    documents: documents.enabled ? documents : null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function escapeTagAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function nameFromUri(uri: string, fallback: string): string {
  if (uri === "") return fallback;

  try {
    const segment = new URL(uri).pathname.split("/").filter(Boolean).pop();
    if (segment === undefined) return fallback;

    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  } catch {
    return fallback;
  }
}

function imageMarker(mimeType: string, bytes: number, name?: string): string {
  const nameAttr =
    name === undefined ? "" : ` name="${escapeTagAttribute(name)}"`;
  return `<image${nameAttr} mimeType="${mimeType}" bytes="${String(bytes)}" />`;
}

async function parseImageData(
  buffer: Buffer,
  options: ParseImagesOptions | null,
  log: Logger,
  name?: string,
): Promise<string> {
  if (options === null) return "";

  const { results, errors } = await parseImagesToB64([buffer], options);

  for (const error of errors) {
    log.warn(
      { filename: error.filename, reason: error.reason },
      "[mcp] Skipped an image content block",
    );
  }

  const [result] = results;
  if (results.length === 0) return "";

  return imageMarker(result.mimeType, buffer.byteLength, name);
}

async function parseAudioData(
  buffer: Buffer,
  mimeType: string,
  options: ParseAudioOptions,
  log: Logger,
): Promise<string> {
  const file = buffersToFiles([buffer], mimeType, ["audio"])[0];
  const parsed = await parseAudioFiles(
    [{ files: file, isLongAudioFile: false }],
    options,
  );

  try {
    for (const error of parsed.errors) {
      log.warn(
        { filename: error.filename, reason: error.reason },
        "[mcp] Skipped an audio content block",
      );
    }

    return parsed.results
      .map(
        (result) =>
          `<video_transcript name="${escapeTagAttribute(result.sourceName)}">\n${result.transcribe}\n</video_transcript>`,
      )
      .join("\n");
  } finally {
    await parsed.cleanup();
  }
}

async function parseResourceBlob(
  resource: Record<string, unknown>,
  blob: string,
  parsers: ResolvedMcpContentParsers,
  log: Logger,
  audioReady: boolean,
): Promise<string> {
  const mimeType =
    typeof resource.mimeType === "string" ? resource.mimeType : "";
  if (mimeType === "") return "";

  const uri = typeof resource.uri === "string" ? resource.uri : "";
  const name = nameFromUri(uri, "file");
  const buffer = Buffer.from(blob, "base64");

  if (mimeType.startsWith("image/")) {
    return parseImageData(buffer, parsers.images, log, name);
  }

  if (mimeType.startsWith("audio/")) {
    if (parsers.audio === null || !audioReady) return "";
    return parseAudioData(buffer, mimeType, parsers.audio, log);
  }

  if (parsers.documents === null) return "";

  try {
    const file = buffersToFiles([buffer], mimeType, [name])[0];
    const parsed = await parseDocuments([file], parsers.documents);

    return parsed
      .map(
        (document) =>
          `<file name="${escapeTagAttribute(document.fileName)}">\n${document.content}\n</file>`,
      )
      .join("\n");
  } catch (err: unknown) {
    log.warn(
      { err, name, mimeType },
      "[mcp] Skipped an unparseable resource blob",
    );
    return "";
  }
}

async function formatContentBlock(
  block: unknown,
  parsers: ResolvedMcpContentParsers | null,
  log: Logger,
  audioReady: boolean,
): Promise<string> {
  if (!isRecord(block)) return "";

  if (typeof block.text === "string") return block.text;

  if (block.type === "resource" && isRecord(block.resource)) {
    const resource = block.resource;
    if (typeof resource.text === "string" && resource.text !== "") {
      return resource.text;
    }
    if (typeof resource.blob === "string" && parsers !== null) {
      return parseResourceBlob(
        resource,
        resource.blob,
        parsers,
        log,
        audioReady,
      );
    }
    return "";
  }

  if (block.type === "resource_link") {
    const uri = typeof block.uri === "string" ? block.uri : "";
    const name = typeof block.name === "string" ? block.name : "";
    const description =
      typeof block.description === "string" ? block.description : "";
    const label = [name, uri].filter(Boolean).join(" ");
    if (!label && !description) return "";
    return description ? `${label}: ${description}`.trim() : label;
  }

  if (typeof block.data !== "string" || parsers === null) return "";

  const buffer = Buffer.from(block.data, "base64");

  if (block.type === "image") {
    return parseImageData(buffer, parsers.images, log);
  }

  if (block.type === "audio") {
    if (parsers.audio === null || !audioReady) return "";
    const mimeType =
      typeof block.mimeType === "string" ? block.mimeType : "audio/bin";
    return parseAudioData(buffer, mimeType, parsers.audio, log);
  }

  return "";
}

/**
 * Flatten MCP content blocks into the text a tool result carries.
 *
 * `parsers` is `null` for the text-only path (error results and the master
 * switch off), which drops every binary block.
 */
export async function contentToText(
  content: unknown,
  parsers: ResolvedMcpContentParsers | null,
  log: Logger,
): Promise<string> {
  if (!Array.isArray(content)) return "";

  const audioReady = parsers?.audio != null && isWhisperConfigured();

  if (parsers?.audio !== null && !audioReady) {
    const audioBlocks = content.filter(
      (block) => isRecord(block) && block.type === "audio",
    ).length;

    if (audioBlocks > 0) {
      log.warn(
        { audio: audioBlocks },
        "[mcp] whisper.cpp is not configured; skipping audio content blocks",
      );
    }
  }

  const texts: string[] = [];

  for (const block of content) {
    const text = await formatContentBlock(block, parsers, log, audioReady);
    if (text !== "") texts.push(text);
  }

  return texts.join("\n");
}

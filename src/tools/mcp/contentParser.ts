import { Buffer } from "node:buffer";
import type { Logger } from "../../config/configSchema";
import { parseDocuments } from "../../utils/documentParser";
import {
  parseImagesToB64,
  type ParseImagesOptions,
} from "../../utils/imageTypeTob64";
import {
  isWhisperConfigured,
  parseAudioFiles,
  type ParseAudioOptions,
} from "../../utils/parseAudioFiles/parseAudioFiles";
import { isFfmpegConfigured } from "../../utils/parseAudioFiles/extractMp4AudioToWav";
import { buffersToFiles } from "../../utils/toFile";
import type {
  BlockResult,
  CollectedContent,
  McpAudioParserOptions,
  McpContentParserOptions,
  McpDocumentParserOptions,
  McpImageParserOptions,
} from "./types/contentParsers";
import type { ResolvedMcpContentParsers } from "./types/internal";
import type { ParsedFilePart } from "~~/src/types";
import { toolResult, type ToolMediaOutput } from "../toolResult";
const NO_PARSERS: ResolvedMcpContentParsers = {
  images: null,
  audio: null,
  documents: null,
};
const EMPTY: BlockResult = { rendered: "", result: "", parts: [] };

function plain(text: string): BlockResult {
  return { rendered: text, result: text, parts: [] };
}

function textAttachment(blocks: string[]): BlockResult {
  if (blocks.length === 0) return EMPTY;
  return {
    rendered: blocks.join("\n"),
    result: "",
    parts: blocks.map((text) => ({ type: "text", text })),
  };
}

/** Normalizes optional per-server binary content parser settings. */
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
): Promise<BlockResult> {
  if (options === null) return EMPTY;

  const { results, errors } = await parseImagesToB64([buffer], options);

  for (const error of errors) {
    log.warn(
      { filename: error.filename, reason: error.reason },
      "[mcp] Skipped an image content block",
    );
  }

  if (results.length === 0) return EMPTY;
  const [result] = results;

  const marker = imageMarker(result.mimeType, buffer.byteLength, name);

  return {
    rendered: marker,
    result: "",
    parts: [
      { type: "text", text: marker },
      { type: "image_url", image_url: { url: result.b64, detail: "auto" } },
    ],
  };
}

async function parseAudioData(
  buffer: Buffer,
  mimeType: string,
  options: ParseAudioOptions,
  log: Logger,
): Promise<BlockResult> {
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

    return textAttachment(
      parsed.results.map(
        (result) =>
          `<video_transcript name="${escapeTagAttribute(result.sourceName)}">\n${result.transcribe}\n</video_transcript>`,
      ),
    );
  } finally {
    await parsed.cleanup();
  }
}

function baseMime(mimeType: string): string {
  return mimeType.split(";", 1)[0].trim().toLowerCase();
}

function isMp4Mime(mimeType: string): boolean {
  const base = baseMime(mimeType);
  return base === "video/mp4" || base === "audio/mp4" || base === "audio/x-m4a";
}

function isAudioOrMp4Mime(mimeType: string): boolean {
  const base = baseMime(mimeType);
  return base.startsWith("audio/") || base === "video/mp4";
}

async function parseResourceBlob(
  resource: Record<string, unknown>,
  blob: string,
  parsers: ResolvedMcpContentParsers,
  log: Logger,
  audioReady: boolean,
  ffmpegReady: boolean,
): Promise<BlockResult> {
  const mimeType =
    typeof resource.mimeType === "string" ? resource.mimeType : "";
  if (mimeType === "") return EMPTY;

  const uri = typeof resource.uri === "string" ? resource.uri : "";
  const name = nameFromUri(uri, "file");
  const buffer = Buffer.from(blob, "base64");

  if (mimeType.startsWith("image/")) {
    return parseImageData(buffer, parsers.images, log, name);
  }

  if (isAudioOrMp4Mime(mimeType)) {
    if (parsers.audio === null || !audioReady) return EMPTY;
    if (isMp4Mime(mimeType) && !ffmpegReady) return EMPTY;
    return parseAudioData(buffer, mimeType, parsers.audio, log);
  }

  if (parsers.documents === null) return EMPTY;

  try {
    const file = buffersToFiles([buffer], mimeType, [name])[0];
    const parsed = await parseDocuments([file], parsers.documents);

    return textAttachment(
      parsed.map(
        (document) =>
          `<file name="${escapeTagAttribute(document.fileName)}">\n${document.content}\n</file>`,
      ),
    );
  } catch (err: unknown) {
    log.warn(
      { err, name, mimeType },
      "[mcp] Skipped an unparseable resource blob",
    );
    return EMPTY;
  }
}

async function formatContentBlock(
  block: unknown,
  parsers: ResolvedMcpContentParsers | null,
  log: Logger,
  audioReady: boolean,
  ffmpegReady: boolean,
): Promise<BlockResult> {
  if (!isRecord(block)) return EMPTY;

  if (typeof block.text === "string") return plain(block.text);

  if (block.type === "resource" && isRecord(block.resource)) {
    const resource = block.resource;
    if (typeof resource.text === "string" && resource.text !== "") {
      return plain(resource.text);
    }
    if (typeof resource.blob === "string" && parsers !== null) {
      return parseResourceBlob(
        resource,
        resource.blob,
        parsers,
        log,
        audioReady,
        ffmpegReady,
      );
    }
    return EMPTY;
  }

  if (block.type === "resource_link") {
    const uri = typeof block.uri === "string" ? block.uri : "";
    const name = typeof block.name === "string" ? block.name : "";
    const description =
      typeof block.description === "string" ? block.description : "";
    const label = [name, uri].filter(Boolean).join(" ");
    if (!label && !description) return EMPTY;
    return plain(description ? `${label}: ${description}`.trim() : label);
  }

  if (typeof block.data !== "string" || parsers === null) return EMPTY;

  const buffer = Buffer.from(block.data, "base64");

  if (block.type === "image") {
    return parseImageData(buffer, parsers.images, log);
  }

  if (block.type === "audio") {
    if (parsers.audio === null || !audioReady) return EMPTY;
    const mimeType =
      typeof block.mimeType === "string" ? block.mimeType : "audio/bin";
    if (isMp4Mime(mimeType) && !ffmpegReady) return EMPTY;
    return parseAudioData(buffer, mimeType, parsers.audio, log);
  }

  return EMPTY;
}

async function collectContent(
  content: unknown,
  parsers: ResolvedMcpContentParsers | null,
  log: Logger,
): Promise<CollectedContent> {
  if (!Array.isArray(content)) {
    return { text: "", resultText: "", parts: [] };
  }

  const audioReady = parsers?.audio !== null && isWhisperConfigured();
  const ffmpegReady = isFfmpegConfigured();

  if (parsers?.audio !== null && !audioReady) {
    const audioBlocks = content.filter((block) => {
      if (!isRecord(block)) return false;
      if (block.type === "audio") return true;
      if (block.type !== "resource" || !isRecord(block.resource)) return false;
      return (
        typeof block.resource.blob === "string" &&
        typeof block.resource.mimeType === "string" &&
        isAudioOrMp4Mime(block.resource.mimeType)
      );
    }).length;
    if (audioBlocks > 0) {
      log.warn(
        { audio: audioBlocks },
        "[mcp] whisper.cpp is not configured; skipping audio content blocks",
      );
    }
  } else if (parsers?.audio !== null && audioReady && !ffmpegReady) {
    const mp4Blocks = content.filter((block) => {
      if (!isRecord(block)) return false;
      if (block.type === "audio") {
        return typeof block.mimeType === "string" && isMp4Mime(block.mimeType);
      }
      if (block.type !== "resource" || !isRecord(block.resource)) return false;
      return (
        typeof block.resource.blob === "string" &&
        typeof block.resource.mimeType === "string" &&
        isMp4Mime(block.resource.mimeType)
      );
    }).length;
    if (mp4Blocks > 0) {
      log.warn(
        { media: mp4Blocks },
        "[mcp] ffmpeg is not configured; skipping MP4/M4A content blocks",
      );
    }
  }

  const rendered: string[] = [];
  const result: string[] = [];
  const parts: ParsedFilePart[] = [];

  for (const block of content) {
    const formatted = await formatContentBlock(
      block,
      parsers,
      log,
      audioReady,
      ffmpegReady,
    );
    if (formatted.rendered !== "") rendered.push(formatted.rendered);
    if (formatted.result !== "") result.push(formatted.result);
    parts.push(...formatted.parts);
  }

  return {
    text: rendered.join("\n"),
    resultText: result.join("\n"),
    parts,
  };
}

/**
 * Flattens MCP content blocks into plain text.
 *
 * `parsers` is `null` for the text-only path (error results and the master
 * switch off), which drops every binary block.
 */
export async function contentToText(
  content: unknown,
  parsers: ResolvedMcpContentParsers | null,
  log: Logger,
): Promise<string> {
  return (await collectContent(content, parsers, log)).text;
}

export async function contentToToolResult(
  content: unknown,
  parsers: ResolvedMcpContentParsers | null,
  log: Logger,
): Promise<string | ToolMediaOutput> {
  const collected = await collectContent(content, parsers, log);
  if (collected.parts.length === 0) return collected.resultText;
  return toolResult(collected.resultText, { parts: collected.parts });
}

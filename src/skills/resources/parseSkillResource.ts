import { Buffer } from "node:buffer";
import { parseFiles } from "../../chat/attachments";
import { imageMarkerFromPart } from "../../chat/media/utils";
import { toolResult, type ToolMediaOutput } from "../../tools/toolResult";
import { isSupportedDocOrText } from "../../utils/isTextFile";
import { inferResourceMime } from "../loader/loadSkillFromDir";
import type {
  SkillResourceContent,
  SkillResourceParserOptions,
} from "../types";

const DEFAULT_MAX_RESOURCE_BYTES = 10 * 1024 * 1024;

const TEXT_LIKE_APPLICATION_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
  "application/x-sh",
  "application/sql",
  "application/graphql",
]);

function escapeTagAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function baseMime(mimeType: string): string {
  return mimeType.split(";", 1)[0].trim().toLowerCase();
}

function isAudioOrMp4Mime(mimeType: string): boolean {
  const base = baseMime(mimeType);
  return base.startsWith("audio/") || base === "video/mp4";
}

function toBuffer(data: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Parse raw skill resource content (text, document, image, or audio) using
 * `@riavzon/ai`'s `parseFiles()` pipeline and `toolResult()` media wrapper.
 *
 * - Text, Markdown, PDF, CSV, XLSX, and code files parse directly to `<file>`
 *   text so both text-only and multimodal models can read them immediately.
 * - Audio files parse via `parseFiles()` into `<video_transcript>` text when
 *   whisper.cpp is configured.
 * - Image assets parse via `parseFiles()` and return a `ToolMediaOutput`
 *   containing both an `<image ... />` text marker and the `image_url` part,
 *   so `resolveToolMedia` forwards images only when `model.tools.media.images`
 *   is enabled while keeping text-only models safe.
 */
export async function parseSkillResource(
  relativePath: string,
  content: SkillResourceContent,
  options: SkillResourceParserOptions = {},
  signal?: AbortSignal,
): Promise<string | ToolMediaOutput> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RESOURCE_BYTES;

  if (typeof content === "string") {
    const byteLength = Buffer.byteLength(content, "utf8");
    if (byteLength > maxBytes) {
      throw new Error(
        `Resource "${relativePath}" (${String(byteLength)} bytes) exceeds maxBytes limit (${String(maxBytes)}).`,
      );
    }
    return `<file name="${escapeTagAttribute(relativePath)}">\n${content}\n</file>`;
  }

  const buffer = toBuffer(content.data);
  const name = content.name ?? relativePath;
  if (buffer.byteLength > maxBytes) {
    throw new Error(
      `Resource "${name}" (${String(buffer.byteLength)} bytes) exceeds maxBytes limit (${String(maxBytes)}).`,
    );
  }

  const mime = baseMime(
    content.mimeType ?? (await inferResourceMime(name, buffer)),
  );

  if (mime.startsWith("image/")) {
    const parts = await parseFiles([{ type: "image", source: buffer }], {
      ...(signal === undefined ? {} : { signal }),
      imageDetail: options.images?.detail ?? "auto",
      images: {
        maxBytes,
        ...options.images,
      },
    });
    const imagePart = parts.find((part) => part.type === "image_url");
    if (imagePart === undefined) {
      throw new Error(`Failed to parse image resource "${name}".`);
    }
    const baseMarker = imageMarkerFromPart(imagePart);
    const namedMarker = baseMarker.replace(
      "<image ",
      `<image name="${escapeTagAttribute(name)}" `,
    );
    return toolResult("", {
      parts: [{ type: "text", text: namedMarker }, imagePart],
    });
  }

  if (isAudioOrMp4Mime(mime)) {
    const parts = await parseFiles(
      [
        {
          type: "audio",
          source: new File([new Uint8Array(buffer)], name, { type: mime }),
        },
      ],
      {
        ...(signal === undefined ? {} : { signal }),
        audio: {
          maxBytes,
          ...options.audio,
        },
      },
    );
    const transcripts = parts
      .filter(
        (part): part is { type: "text"; text: string } => part.type === "text",
      )
      .map((part) => part.text);
    if (transcripts.length === 0) {
      return `[Audio resource "${name}" could not be transcribed because whisper.cpp is not configured.]`;
    }
    return transcripts.join("\n\n");
  }

  const normalizedDocMime =
    TEXT_LIKE_APPLICATION_MIMES.has(mime) ||
    (mime === "application/octet-stream" &&
      (await isSupportedDocOrText(buffer)))
      ? "text/plain"
      : mime;

  const parts = await parseFiles(
    [
      {
        type: "document",
        source: { data: buffer, name, mimeType: normalizedDocMime },
      },
    ],
    {
      ...(signal === undefined ? {} : { signal }),
      documents: {
        maxFiles: 1,
        maxBytes,
        ...options.documents,
      },
    },
  );

  return parts
    .filter(
      (part): part is { type: "text"; text: string } => part.type === "text",
    )
    .map((part) => part.text)
    .join("\n\n");
}

import { parseFiles } from "../chat/attachments";
import { imageMarkerFromPart } from "../chat/media/utils";
import { getConfiguration } from "../config";
import type { ParsedFilePart } from "../types/MessageContent";
import type { ToolLoopMediaOptions } from "../types/ToolMedia";
import { isToolMediaOutput } from "./toolResult";

export interface ResolvedToolMedia {
  /** The tool's own content, before attachment text is added. */
  rawContent: unknown;
  /** Attachment parts: document and transcript text, image markers, image payloads. */
  parts: ParsedFilePart[];
}

function branchOptions<T extends { maxBytes?: number }>(
  options: T | undefined,
  enabled: boolean,
  shared: number | undefined,
): T | undefined {
  if (!enabled || options === undefined) return undefined;
  return shared === undefined || options.maxBytes !== undefined
    ? options
    : { ...options, maxBytes: shared };
}

export async function resolveToolMedia(
  rawResult: unknown,
  meta: { toolName: string; toolCallId: string },
  media: ToolLoopMediaOptions | undefined,
  signal?: AbortSignal,
): Promise<ResolvedToolMedia> {
  if (!isToolMediaOutput(rawResult)) {
    return { rawContent: rawResult, parts: [] };
  }

  const log = getConfiguration().logger;
  const imageOptions = media?.images;
  const imageDetail = imageOptions?.detail;
  const imagesEnabled = imageOptions?.enabled === true;
  const documentsEnabled = media?.documents?.enabled === true;
  const audioEnabled = media?.audio?.enabled === true;
  const parts: ParsedFilePart[] = [];

  for (const part of rawResult.parts ?? []) {
    if (part.type === "text") {
      parts.push(part);
      continue;
    }
    if (!imagesEnabled) continue;
    parts.push({
      type: "image_url",
      image_url: {
        url: part.image_url.url,
        detail: imageDetail ?? part.image_url.detail,
      },
    });
  }

  const files = rawResult.files ?? [];
  const allowedFiles = files.filter((file) => {
    if (file.type === "image") return imagesEnabled;
    if (file.type === "document") return documentsEnabled;
    return audioEnabled;
  });

  if (allowedFiles.length > 0) {
    try {
      const documentOptions = branchOptions(
        media?.documents,
        documentsEnabled,
        media?.maxBytes,
      );
      const toolImageOptions = branchOptions(
        imageOptions,
        imagesEnabled,
        media?.maxBytes,
      );
      const toolAudioOptions = branchOptions(
        media?.audio,
        audioEnabled,
        media?.maxBytes,
      );
      const parsed = await parseFiles(allowedFiles, {
        signal,
        concurrency: media?.concurrency,
        imageDetail: imageDetail ?? "auto",
        ...(documentOptions === undefined
          ? {}
          : { documents: documentOptions }),
        ...(toolImageOptions === undefined ? {} : { images: toolImageOptions }),
        ...(toolAudioOptions === undefined ? {} : { audio: toolAudioOptions }),
      });

      for (const part of parsed) {
        if (part.type === "image_url") {
          parts.push({ type: "text", text: imageMarkerFromPart(part) });
        }
        parts.push(part);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      log.warn(
        { tool: meta.toolName, err },
        "[tools] Failed to parse binary files returned by tool",
      );
    }
  }

  const omitted: string[] = [];
  if (!imagesEnabled) {
    const count = files.filter((file) => file.type === "image").length;
    if (count > 0) omitted.push(`${String(count)} image(s)`);
  }

  if (!documentsEnabled) {
    const count = files.filter((file) => file.type === "document").length;
    if (count > 0) omitted.push(`${String(count)} document(s)`);
  }

  if (!audioEnabled) {
    const count = files.filter((file) => file.type === "audio").length;
    if (count > 0) omitted.push(`${String(count)} audio file(s)`);
  }

  if (omitted.length > 0) {
    parts.push({
      type: "text",
      text: `[Tool attachments omitted because model.tools.media is not enabled for them: ${omitted.join(", ")}]`,
    });
  }

  return { rawContent: rawResult.content, parts };
}

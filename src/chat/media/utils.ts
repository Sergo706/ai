import type { ParsedFilePart, ToolImagePart } from "~~/src/types";
import type { RenderedToolResult } from "./types";
import type { ChatCompletionMessageParam } from "openai/resources";

export function imageMarkerFromPart(part: ToolImagePart): string {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(part.image_url.url);
  const mimeType = match?.[1] ?? "application/octet-stream";
  const bytes = match === null ? 0 : Buffer.from(match[2], "base64").byteLength;
  return `<image mimeType="${mimeType}" bytes="${String(bytes)}" />`;
}

/**
 * Turn one stored tool result into the exact text and images the model sees.
 */
export function renderToolResult(
  result: string,
  parts: readonly ParsedFilePart[] = [],
): RenderedToolResult {
  const blocks: string[] = [];
  const images: ToolImagePart[] = [];

  if (result.trim().length > 0) blocks.push(result);

  for (const part of parts) {
    if (part.type === "text") blocks.push(part.text);
    else images.push(part);
  }

  return { text: blocks.join("\n\n"), images };
}

export const TOOL_MEDIA_MESSAGE_PREFIX = "[Tool image output";
export function isToolMediaMessage(
  message: ChatCompletionMessageParam | undefined,
): boolean {
  if (message?.role !== "user") return false;
  const content = message.content;
  if (typeof content === "string") {
    return content.startsWith(TOOL_MEDIA_MESSAGE_PREFIX);
  }
  if (!Array.isArray(content) || content.length === 0) return false;
  const first = content[0];
  return (
    first.type === "text" && first.text.startsWith(TOOL_MEDIA_MESSAGE_PREFIX)
  );
}

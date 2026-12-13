import type { ChatCompletionContentPart } from "openai/resources";
import type { ParsedFilePart } from "../types/MessageContent";

const USER_MESSAGE_MARKER = "[USER MESSAGE]";

function promptBlock(message: string): string {
  return `${USER_MESSAGE_MARKER}\n${message}`;
}

/**
 * Merge parsed attachment parts with the user's prompt into the exact content
 * the provider receives.
 *
 * Text-only parts collapse to one string. Any image forces the content-part
 * array so the model receives the actual image. The prompt is marked explicitly
 * when attachments are present, so it is not confused with file/transcript text.
 */
export function buildUserContent(
  parts: readonly ParsedFilePart[],
  message: string,
): string | ChatCompletionContentPart[] {
  const text: string[] = [];
  let hasImage = false;

  for (const part of parts) {
    if (part.type === "text") text.push(part.text);
    else hasImage = true;
  }

  if (!hasImage) {
    return text.length === 0
      ? message
      : `${text.join("\n\n")}\n\n${promptBlock(message)}`;
  }

  const content: ChatCompletionContentPart[] = [];

  for (const part of parts) {
    content.push(
      part.type === "text"
        ? { type: "text", text: part.text }
        : {
            type: "image_url",
            image_url: {
              url: part.image_url.url,
              detail: part.image_url.detail,
            },
          },
    );
  }

  content.push({ type: "text", text: promptBlock(message) });
  return content;
}

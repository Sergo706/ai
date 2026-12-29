import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources";

export const DEFAULT_CHARS_PER_TOKEN = 3.6;
/** Estimated token cost of one `detail: "high"` image part. */
export const HIGH_DETAIL_IMAGE_TOKENS = 765;
const TOOL_DEFINITION_OVERHEAD_TOKENS = 16;

/**
 * Estimate token cost of tool definitions sent on every round.
 * Compute once per turn; `availableTools` is immutable inside the loop.
 */
export function estimateToolDefinitionsTokens(
  tools: readonly ChatCompletionTool[],
  charsPerToken = DEFAULT_CHARS_PER_TOKEN,
): number {
  let total = 0;
  for (const tool of tools) {
    total += TOOL_DEFINITION_OVERHEAD_TOKENS;
    total += estimateTextTokens(JSON.stringify(tool), charsPerToken);
  }
  return total;
}

function partText(content: unknown): string {
  if (typeof content === "string") return content;

  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === "object" && "text" in part) {
          const text = (part as { text?: unknown }).text;
          return typeof text === "string" ? text : "";
        }
        return "";
      })
      .join(" ");
  }

  return "";
}

function isHighDetailImagePart(part: unknown): boolean {
  if (!part || typeof part !== "object" || !("image_url" in part)) {
    return false;
  }
  const imageUrl = (part as { image_url?: unknown }).image_url;
  if (!imageUrl || typeof imageUrl !== "object") return false;
  return (imageUrl as { detail?: unknown }).detail === "high";
}

function nonTextPartChars(
  content: unknown,
  nonTextPartTokens: number,
  charsPerToken: number,
): number {
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const part of content) {
    if (part && typeof part === "object" && "text" in part) continue;
    chars += isHighDetailImagePart(part)
      ? HIGH_DETAIL_IMAGE_TOKENS * charsPerToken
      : nonTextPartTokens * 3;
  }
  return chars;
}

/**
 * Estimate the token cost of one chat message.
 *
 * Counts text content, tool calls, non-text parts, and the per-message overhead
 * a provider adds. `image_url` parts with `detail: "high"` use the provider's
 * high-detail image budget instead of the flat stand-in.
 *
 * @param message - The message to measure.
 * @param MESSAGE_OVERHEAD_TOKENS - Role header and separators per message.
 * @default MESSAGE_OVERHEAD_TOKENS 4
 * @param CHARS_PER_TOKEN - Characters per token for the estimate.
 * @default CHARS_PER_TOKEN 3.6
 * @param NON_TEXT_PART_TOKENS - Stand-in for an image or audio part.
 * @default NON_TEXT_PART_TOKENS 85
 * @returns The estimated token count.
 */
export function estimateMessageTokens(
  message: ChatCompletionMessageParam,
  /** Role header and separators a provider adds per message. */
  MESSAGE_OVERHEAD_TOKENS = 4,
  /** Rough characters per token for English prose. Real tokenizers sit near 4. */
  CHARS_PER_TOKEN = 3.6,
  /** A structured content part that is not text (image, audio) has no char count. */
  NON_TEXT_PART_TOKENS = 85,
): number {
  const record = message as unknown as Record<string, unknown>;

  let chars = partText(record.content).length;
  chars += nonTextPartChars(
    record.content,
    NON_TEXT_PART_TOKENS,
    CHARS_PER_TOKEN,
  );

  if (Array.isArray(record.tool_calls)) {
    for (const call of record.tool_calls) {
      const fn = (call as { function?: { name?: string; arguments?: string } })
        .function;
      chars += (fn?.name?.length ?? 0) + (fn?.arguments?.length ?? 8);
    }
  }

  if (typeof record.reasoning_content === "string") {
    chars += record.reasoning_content.length;
  }

  if (typeof record.name === "string") chars += record.name.length;

  return Math.ceil(chars / CHARS_PER_TOKEN) + MESSAGE_OVERHEAD_TOKENS;
}

/**
 * Estimate the token cost of a message list.
 *
 * The sum of {@link estimateMessageTokens} over `messages`.
 *
 * @param messages - The messages to measure.
 * @param MESSAGE_OVERHEAD_TOKENS - Role header and separators per message.
 * @default MESSAGE_OVERHEAD_TOKENS 4
 * @param CHARS_PER_TOKEN - Characters per token for the estimate.
 * @default CHARS_PER_TOKEN 3.6
 * @param NON_TEXT_PART_TOKENS - Stand-in for an image or audio part.
 * @default NON_TEXT_PART_TOKENS 85
 * @returns The estimated token count.
 * @example
 * ```ts
 * if (estimateMessagesTokens(messages) > 8000) await compact(messages);
 * ```
 */
export function estimateMessagesTokens(
  messages: readonly ChatCompletionMessageParam[],
  /** Role header and separators a provider adds per message. */
  MESSAGE_OVERHEAD_TOKENS = 4,
  /** Rough characters per token for English prose. Real tokenizers sit near 4. */
  CHARS_PER_TOKEN = 3.6,
  /** A structured content part that is not text (image, audio) has no char count. */
  NON_TEXT_PART_TOKENS = 85,
): number {
  return messages.reduce(
    (sum, message) =>
      sum +
      estimateMessageTokens(
        message,
        MESSAGE_OVERHEAD_TOKENS,
        CHARS_PER_TOKEN,
        NON_TEXT_PART_TOKENS,
      ),
    0,
  );
}

/**
 * Estimate tokens for plain text from its length.
 *
 * @param text - The text to measure.
 * @param CHARS_PER_TOKEN_ESTIMATE - Characters per token.
 * @returns The estimated token count, rounded up.
 */
export function estimateTextTokens(
  text: string,
  CHARS_PER_TOKEN_ESTIMATE: number,
): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}

/**
 * Estimated token cost of one non-text content part.
 *
 * Uses the same split as `estimateMessageTokens`: high-detail images use
 * `HIGH_DETAIL_IMAGE_TOKENS`; other parts use the flat stand-in.
 */
export function estimateNonTextPartTokens(
  part: unknown,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN,
  nonTextPartTokens = 85,
): number {
  const chars = isHighDetailImagePart(part)
    ? HIGH_DETAIL_IMAGE_TOKENS * charsPerToken
    : nonTextPartTokens * 3;
  return Math.ceil(chars / charsPerToken);
}

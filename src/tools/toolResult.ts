import type { FileInput } from "../chat/attachments";
import type { ParsedFilePart } from "../types/MessageContent";

const TOOL_RESULT_BRAND: unique symbol = Symbol.for("@riavzon/ai.toolResult");

/**
 * Structured tool output that carries binary attachments alongside its text.
 *
 * The tool loop serialises `content` into the `tool` message, parses `files`
 * (or consumes pre-parsed `parts`), and sends images through the round's
 * synthetic `user` message. The symbol brand keeps the value out of JSON
 * tool-result caches.
 */
export interface ToolMediaOutput {
  readonly [TOOL_RESULT_BRAND]: true;
  /** Primary text or JSON-serializable payload sent in the `role: "tool"` message. */
  readonly content: unknown;
  /** Raw binary inputs parsed by the tool loop's media parsers. */
  readonly files?: readonly FileInput[];
  /** Already-parsed parts, e.g. from MCP content parsers. */
  readonly parts?: readonly ParsedFilePart[];
}

/**
 * Return structured text alongside binary files or pre-parsed multimodal parts
 * from any custom or MCP tool handler.
 *
 * @param content - Primary tool result serialized into the `tool` message.
 * @param media - Raw files to parse, pre-parsed parts, or both.
 * @returns A branded {@link ToolMediaOutput}.
 */
export function toolResult(
  content: unknown,
  media: {
    files?: readonly FileInput[];
    parts?: readonly ParsedFilePart[];
  } = {},
): ToolMediaOutput {
  return {
    [TOOL_RESULT_BRAND]: true,
    content,
    ...(media.files === undefined ? {} : { files: media.files }),
    ...(media.parts === undefined ? {} : { parts: media.parts }),
  };
}

/** Type guard for values created by {@link toolResult}. */
export function isToolMediaOutput(value: unknown): value is ToolMediaOutput {
  return (
    typeof value === "object" &&
    value !== null &&
    TOOL_RESULT_BRAND in value &&
    (value as ToolMediaOutput)[TOOL_RESULT_BRAND]
  );
}

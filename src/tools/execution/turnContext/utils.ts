import { ChatCompletionMessageParam } from "openai/resources";
import { ToolRoundRecord } from "./types";

export const DEFAULT_CONTEXT_RESERVE_TOKENS = 8_192;
export const DEFAULT_KEEP_RECENT_ROUNDS = 2;
export const DEFAULT_SUMMARY_MAX_TOKENS = 2_048;
export const DEFAULT_SUMMARY_TEMPERATURE = 0.2;
export const PRUNE_MIN_TOKENS = 64;
export const MIN_TRUNCATED_TOOL_TOKENS = 128;
export const MAX_CALIBRATION = 2.5;

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part && typeof part === "object" && "text" in part) {
        const text = (part as { text?: unknown }).text;
        return typeof text === "string" ? text : "";
      }
      return "";
    })
    .join("\n");
}

export function flattenRounds(
  rounds: readonly ToolRoundRecord[],
): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [];
  for (const record of rounds) {
    out.push(record.assistantMessage);
    for (const entry of record.toolMessages) out.push(entry.message);
    if (record.mediaMessage !== undefined) out.push(record.mediaMessage);
  }
  return out;
}

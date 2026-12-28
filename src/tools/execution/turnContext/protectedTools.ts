import type { ChatCompletionMessageParam } from "openai/resources";
import type { ToolRoundRecord } from "./types";
import { contentText } from "./utils";

/** One protected tool output preserved verbatim across mid-turn summarization. */
export interface PinnedProtectedOutput {
  round: number;
  toolName: string;
  content: string;
}

function toolEntryKey(
  record: ToolRoundRecord,
  toolName: string,
  toolCallId: string,
  content: string,
): string {
  const call = record.assistantMessage.tool_calls?.find(
    (item) => item.id === toolCallId,
  );
  if (call?.type === "function") {
    return `${toolName}\0${call.function.arguments}`;
  }
  return `${toolName}\0${content}`;
}

/**
 * Collect protected tool outputs from rounds already folded into a rolling
 * summary, deduplicating repeated calls (keeping the latest) and skipping any
 * identical call already kept verbatim in later rounds.
 */
export function collectPinnedProtectedOutputs(
  summarizedRounds: readonly ToolRoundRecord[],
  verbatimRounds: readonly ToolRoundRecord[],
  protectedToolNames: ReadonlySet<string> | undefined,
): PinnedProtectedOutput[] {
  if (protectedToolNames === undefined || protectedToolNames.size === 0) {
    return [];
  }

  const alreadyVerbatim = new Set<string>();
  for (const record of verbatimRounds) {
    for (const entry of record.toolMessages) {
      if (!protectedToolNames.has(entry.toolName)) continue;
      const content = contentText(entry.message.content).trim();
      if (content.length === 0) continue;
      alreadyVerbatim.add(
        toolEntryKey(
          record,
          entry.toolName,
          entry.message.tool_call_id,
          content,
        ),
      );
    }
  }

  const latestByKey = new Map<string, PinnedProtectedOutput>();
  for (const record of summarizedRounds) {
    for (const entry of record.toolMessages) {
      if (!protectedToolNames.has(entry.toolName)) continue;
      const content = contentText(entry.message.content).trim();
      if (content.length === 0) continue;
      const key = toolEntryKey(
        record,
        entry.toolName,
        entry.message.tool_call_id,
        content,
      );
      if (alreadyVerbatim.has(key)) continue;
      latestByKey.delete(key);
      latestByKey.set(key, {
        round: record.round,
        toolName: entry.toolName,
        content,
      });
    }
  }

  return Array.from(latestByKey.values());
}

/**
 * Check whether an atomic pruned tool-round group contains any protected tool
 * call so last-resort dropping evicts unprotected rounds first.
 */
export function groupHasProtectedTool(
  group: readonly ChatCompletionMessageParam[],
  protectedToolNames: ReadonlySet<string> | undefined,
): boolean {
  if (protectedToolNames === undefined || protectedToolNames.size === 0) {
    return false;
  }
  const first = group[0];
  if (first.role !== "assistant" || !Array.isArray(first.tool_calls)) {
    return false;
  }
  return first.tool_calls.some(
    (call) =>
      call.type === "function" && protectedToolNames.has(call.function.name),
  );
}

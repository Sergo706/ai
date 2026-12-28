import {
  ChatCompletionMessageParam,
  ChatCompletionToolMessageParam,
} from "openai/resources";
import { ToolRoundRecord } from "./types";
import { contentText, flattenRounds, MIN_TRUNCATED_TOOL_TOKENS } from "./utils";
import { estimateTextTokens, truncateTextByTokens } from "~~/src/utils";

export function truncateKeptRoundResults(
  rounds: readonly ToolRoundRecord[],
  excessTokens: number,
  charsPerToken: number,
  protectedToolNames?: ReadonlySet<string>,
): { messages: ChatCompletionMessageParam[]; truncatedCount: number } {
  const items = rounds.flatMap((r) =>
    r.toolMessages
      .filter((entry) => !protectedToolNames?.has(entry.toolName))
      .map((entry) => {
        const raw = contentText(entry.message.content);
        return {
          message: entry.message,
          toolName: entry.toolName,
          raw,
          tokens: estimateTextTokens(raw, charsPerToken),
        };
      }),
  );

  const reducibleTotal = items.reduce(
    (sum, item) => sum + Math.max(0, item.tokens - MIN_TRUNCATED_TOOL_TOKENS),
    0,
  );
  if (reducibleTotal <= 0) {
    return { messages: flattenRounds(rounds), truncatedCount: 0 };
  }

  const shrinkRatio = Math.min(1, Math.max(0, excessTokens) / reducibleTotal);
  const replacements = new Map<ChatCompletionToolMessageParam, string>();
  let truncatedCount = 0;

  for (const item of items) {
    const reducible = Math.max(0, item.tokens - MIN_TRUNCATED_TOOL_TOKENS);
    if (reducible === 0) continue;
    const target = Math.max(
      MIN_TRUNCATED_TOOL_TOKENS,
      Math.floor(item.tokens - reducible * shrinkRatio),
    );
    if (target >= item.tokens) continue;
    const result = truncateTextByTokens(item.raw, target, {
      charsPerToken,
      label: item.toolName,
    });
    if (result.truncated) {
      replacements.set(item.message, result.text);
      truncatedCount += 1;
    }
  }

  const messages: ChatCompletionMessageParam[] = [];
  for (const r of rounds) {
    messages.push(r.assistantMessage);
    for (const entry of r.toolMessages) {
      const capped = replacements.get(entry.message);
      messages.push(
        capped === undefined
          ? entry.message
          : {
              role: "tool",
              tool_call_id: entry.message.tool_call_id,
              content: capped,
            },
      );
    }
    if (r.mediaMessage !== undefined) messages.push(r.mediaMessage);
  }

  return { messages, truncatedCount };
}

import {
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
} from "openai/resources";
import {
  estimateMessagesTokens,
  estimateTextTokens,
  truncateTextByTokens,
} from "~~/src/utils";
import { isToolMediaMessage } from "../../../chat/media/utils";

export function trimBaseMessagesToBudget(
  baseMessages: readonly ChatCompletionMessageParam[],
  maxTokens: number,
  charsPerToken: number,
): {
  messages: ChatCompletionMessageParam[];
  dropped: number;
  truncated: boolean;
} {
  const working = [...baseMessages];
  let dropped = 0;
  let truncated = false;

  let firstNonSystem = 0;
  while (
    firstNonSystem < working.length &&
    working[firstNonSystem]?.role === "system"
  ) {
    firstNonSystem += 1;
  }

  const tokensOf = () =>
    estimateMessagesTokens(working, undefined, charsPerToken);

  while (tokensOf() > maxTokens && working.length - firstNonSystem > 1) {
    const removed = working[firstNonSystem];
    working.splice(firstNonSystem, 1);
    dropped += 1;

    if (
      removed.role === "assistant" &&
      Array.isArray(removed.tool_calls) &&
      removed.tool_calls.length > 0
    ) {
      while (
        firstNonSystem < working.length - 1 &&
        working[firstNonSystem]?.role === "tool"
      ) {
        working.splice(firstNonSystem, 1);
        dropped += 1;
      }
      if (
        firstNonSystem < working.length - 1 &&
        isToolMediaMessage(working[firstNonSystem])
      ) {
        working.splice(firstNonSystem, 1);
        dropped += 1;
      }
    }
  }

  if (tokensOf() > maxTokens && working.length > 0) {
    const lastIndex = working.length - 1;
    const last = working[lastIndex];

    if (last.role === "user") {
      const excess = tokensOf() - maxTokens;

      if (typeof last.content === "string") {
        const currentTokens = estimateTextTokens(last.content, charsPerToken);
        const target = Math.max(64, currentTokens - excess);
        const capped = truncateTextByTokens(last.content, target, {
          charsPerToken,
          label: "user prompt",
        });
        if (capped.truncated) {
          working[lastIndex] = { role: "user", content: capped.text };
          truncated = true;
        }
      } else if (Array.isArray(last.content)) {
        let remaining = excess;
        const nextParts = last.content.map(
          (part): ChatCompletionContentPart => {
            if (remaining <= 0 || part.type !== "text") return part;
            const partTokens = estimateTextTokens(part.text, charsPerToken);
            if (partTokens <= 64) return part;
            const shed = Math.min(remaining, partTokens - 64);
            const capped = truncateTextByTokens(part.text, partTokens - shed, {
              charsPerToken,
              label: "attachment",
            });
            remaining -= Math.max(0, partTokens - capped.finalTokens);
            if (capped.truncated) truncated = true;
            return { type: "text", text: capped.text };
          },
        );
        working[lastIndex] = { role: "user", content: nextParts };
      }
    }
  }

  return { messages: working, dropped, truncated };
}

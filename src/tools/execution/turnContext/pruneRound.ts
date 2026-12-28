/* eslint-disable @typescript-eslint/restrict-template-expressions */
import { ChatCompletionMessageParam } from "openai/resources";
import { ToolRoundRecord } from "./types";
import { contentText, PRUNE_MIN_TOKENS } from "./utils";
import { estimateTextTokens } from "~~/src/utils";

export function pruneRound(
  record: ToolRoundRecord,
  charsPerToken: number,
  protectedToolNames?: ReadonlySet<string>,
): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [record.assistantMessage];
  for (const entry of record.toolMessages) {
    if (protectedToolNames?.has(entry.toolName)) {
      out.push(entry.message);
      continue;
    }
    const raw = contentText(entry.message.content);
    const tokens = estimateTextTokens(raw, charsPerToken);
    if (tokens <= PRUNE_MIN_TOKENS) {
      out.push(entry.message);
      continue;
    }
    out.push({
      role: "tool",
      tool_call_id: entry.message.tool_call_id,
      content: `[Mid-turn context guard: output of "${entry.toolName}" from round ${record.round + 1} (~${tokens} tokens) omitted to stay within the context budget. Re-run the tool if you need exact details.]`,
    });
  }
  return out;
}

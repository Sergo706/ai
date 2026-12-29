/* eslint-disable @typescript-eslint/restrict-template-expressions */
import { truncateTextByTokens } from "~~/src/utils";
import { ToolRoundRecord } from "./types";
import { contentText } from "./utils";

export function buildSummaryPrompt(
  previousSummary: string | null,
  rounds: readonly ToolRoundRecord[],
  maxExcerptTokens: number,
  charsPerToken: number,
): string {
  const perRoundBudget = Math.max(
    128,
    Math.floor(maxExcerptTokens / Math.max(1, rounds.length)),
  );
  const lines: string[] = [];

  for (const r of rounds) {
    lines.push(`--- Round ${r.round + 1} ---`);
    const callCount = r.assistantMessage.tool_calls?.length ?? 0;
    const partCount = 1 + callCount + r.toolMessages.length;
    const partBudget = Math.max(64, Math.floor(perRoundBudget / partCount));

    const assistantText = contentText(r.assistantMessage.content).trim();
    if (assistantText) {
      lines.push(
        `assistant: ${
          truncateTextByTokens(assistantText, partBudget, {
            charsPerToken,
            label: "assistant",
          }).text
        }`,
      );
    }

    for (const call of r.assistantMessage.tool_calls ?? []) {
      if (call.type !== "function") continue;
      const args = truncateTextByTokens(call.function.arguments, partBudget, {
        charsPerToken,
        label: call.function.name,
      }).text;
      lines.push(`tool_call: ${call.function.name}(${args})`);
    }

    for (const t of r.toolMessages) {
      const body = contentText(t.message.content);
      lines.push(
        `tool_result[${t.toolName}]: ${
          truncateTextByTokens(body, partBudget, {
            charsPerToken,
            label: t.toolName,
          }).text
        }`,
      );
    }
  }

  const header = previousSummary
    ? `Existing mid-turn working summary:\n${previousSummary}\n\n`
    : "";

  return `${header}Merge the existing working summary (if any) with the new tool-execution rounds below into one concise, factual working summary for continuing the current task.
- Preserve the current goal, active plan, and exact remaining steps to complete the task
- Preserve exact file paths created, modified, or inspected, plus key exported symbol names, types, and function signatures
- Preserve concrete facts, IDs, durations/figures, URLs, and verified findings
- Preserve failed tool attempts and constraints so they are not repeated
- Do not invent anything not present in the tool outputs

New tool rounds:
${lines.join("\n")}`;
}

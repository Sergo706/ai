import { ChatCompletionMessageParam } from "openai/resources";
import { estimateMessagesTokens } from "~~/src/utils";
import { ToolRoundRecord } from "./types";

export const DEFAULT_CONTEXT_RESERVE_TOKENS = 8_192;
export const DEFAULT_KEEP_RECENT_ROUNDS = 2;
export const DEFAULT_SUMMARY_MAX_TOKENS = 4_096;
export const DEFAULT_SUMMARY_TEMPERATURE = 0.2;
export const MAX_SUMMARY_EXCERPT_TOKENS = 64_000;
export const DEFAULT_RECENT_TAIL_BUDGET_RATIO = 0.35;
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

/**
 * Choose how many recent rounds to keep verbatim during a compaction pass.
 *
 * Uses `keepRecentRounds` as a minimum floor and expands backward up to 35% of
 * `effectiveBudget` while leaving at least one uncovered older round to fold,
 * so multi-file reads on large windows are not evicted one round at a time.
 */
export function selectInitialKeepCount(args: {
  rounds: readonly ToolRoundRecord[];
  keepRecentRounds: number;
  throughRound: number | null;
  effectiveBudget: number;
  charsPerToken: number;
  calibration: number;
}): number {
  const {
    rounds,
    keepRecentRounds,
    throughRound,
    effectiveBudget,
    charsPerToken,
    calibration,
  } = args;
  if (keepRecentRounds <= 0 || rounds.length === 0) return 0;

  const minKeep = Math.min(keepRecentRounds, rounds.length);
  const alreadyCovered = throughRound ?? -1;
  const tailBudget = Math.floor(
    effectiveBudget * DEFAULT_RECENT_TAIL_BUDGET_RATIO,
  );

  let keepCount = minKeep;
  let keptTokens = Math.ceil(
    estimateMessagesTokens(
      flattenRounds(rounds.slice(rounds.length - keepCount)),
      undefined,
      charsPerToken,
    ) * calibration,
  );

  while (keepCount < rounds.length) {
    const candidateIdx = rounds.length - keepCount - 1;
    if (candidateIdx <= 0 || rounds[candidateIdx - 1].round <= alreadyCovered) {
      break;
    }
    const candidateTokens = Math.ceil(
      estimateMessagesTokens(
        flattenRounds([rounds[candidateIdx]]),
        undefined,
        charsPerToken,
      ) * calibration,
    );
    if (keptTokens + candidateTokens > tailBudget) break;
    keptTokens += candidateTokens;
    keepCount += 1;
  }

  return keepCount;
}

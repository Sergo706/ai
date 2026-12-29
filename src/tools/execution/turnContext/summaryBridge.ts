import type { ChatCompletionMessageParam } from "openai/resources";
import type { ToolLoopContextOptions } from "~~/src/types";
import {
  collectPinnedProtectedOutputs,
  type PinnedProtectedOutput,
} from "./protectedTools";
import type {
  MidTurnSummaryState,
  ResolvedSummaryOptions,
  ToolRoundRecord,
} from "./types";
import {
  DEFAULT_SUMMARY_MAX_TOKENS,
  DEFAULT_SUMMARY_TEMPERATURE,
  flattenRounds,
} from "./utils";

/** Normalize `context.summarize` into concrete summary call options. */
export function resolveSummaryOptions(
  summarize: ToolLoopContextOptions["summarize"],
): ResolvedSummaryOptions | null {
  if (!summarize) return null;
  if (summarize === true) {
    return {
      maxTokens: DEFAULT_SUMMARY_MAX_TOKENS,
      temperature: DEFAULT_SUMMARY_TEMPERATURE,
    };
  }
  return {
    maxTokens: summarize.maxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS,
    temperature: summarize.temperature ?? DEFAULT_SUMMARY_TEMPERATURE,
    ...(summarize.model === undefined ? {} : { model: summarize.model }),
  };
}

/**
 * Format the synthetic assistant/user bridge carrying an in-memory working
 * summary and any verbatim pinned outputs from summarized rounds.
 */
export function buildSummaryBridge(
  summary: MidTurnSummaryState,
  hasFollowing: boolean,
  pinnedOutputs: readonly PinnedProtectedOutput[] = [],
): ChatCompletionMessageParam[] {
  const bridge: ChatCompletionMessageParam[] = [
    {
      role: "assistant",
      // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      content: `[Mid-turn working summary through round ${summary.throughRound + 1}]\n${summary.text}`,
    },
  ];
  if (pinnedOutputs.length > 0) {
    const pinnedBody = pinnedOutputs
      .map(
        (item) =>
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          `[Pinned verbatim output of "${item.toolName}" from round ${item.round + 1}]\n${item.content}`,
      )
      .join("\n\n");
    bridge.push({
      role: "user",
      content: hasFollowing
        ? `[System Note: Pinned tool outputs preserved verbatim from earlier rounds:]\n\n${pinnedBody}\n\n[System Note: Continue the task above using the working summary, the pinned outputs, and the verbatim tool rounds below.]`
        : `[System Note: Pinned tool outputs preserved verbatim from earlier rounds:]\n\n${pinnedBody}`,
    });
  } else if (hasFollowing) {
    bridge.push({
      role: "user",
      content:
        "[System Note: Continue the task above using the working summary and the verbatim tool rounds below.]",
    });
  }
  return bridge;
}

/**
 * Assemble the active prompt using an already-carried rolling summary plus
 * every post-summary round verbatim (used for hysteresis budget checks).
 */
export function buildCarriedSummaryMessages(args: {
  baseMessages: readonly ChatCompletionMessageParam[];
  rounds: readonly ToolRoundRecord[];
  trailingMessages: readonly ChatCompletionMessageParam[];
  summary: MidTurnSummaryState;
  protectedToolNames: ReadonlySet<string> | undefined;
}): ChatCompletionMessageParam[] {
  const {
    baseMessages,
    rounds,
    trailingMessages,
    summary,
    protectedToolNames,
  } = args;
  const summarized = rounds.filter((r) => r.round <= summary.throughRound);
  const afterSummary = rounds.filter((r) => r.round > summary.throughRound);
  const pinnedOutputs = collectPinnedProtectedOutputs(
    summarized,
    afterSummary,
    protectedToolNames,
  );
  const bridge = buildSummaryBridge(
    summary,
    afterSummary.length > 0 || trailingMessages.length > 0,
    pinnedOutputs,
  );
  return [
    ...baseMessages,
    ...bridge,
    ...flattenRounds(afterSummary),
    ...trailingMessages,
  ];
}

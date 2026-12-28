import { ChatCompletionMessageParam } from "openai/resources";
import {
  MidTurnSummaryState,
  PrepareTurnMessagesInput,
  PrepareTurnMessagesResult,
  RenderedTurn,
  ResolvedSummaryOptions,
} from "./types";
import { validateToolLoopContext } from "./validateToolLoopContext";
import { DEFAULT_CHARS_PER_TOKEN, estimateMessagesTokens } from "~~/src/utils";
import {
  DEFAULT_CONTEXT_RESERVE_TOKENS,
  DEFAULT_KEEP_RECENT_ROUNDS,
  DEFAULT_SUMMARY_MAX_TOKENS,
  DEFAULT_SUMMARY_TEMPERATURE,
  flattenRounds,
  MAX_CALIBRATION,
} from "./utils";
import {
  ToolContextCompactionInfo,
  ToolLoopContextOptions,
} from "~~/src/types";
import { buildSummaryPrompt } from "./buildSummaryPrompt";
import { RequestAbortedError } from "../errors";
import { getConfiguration } from "~~/src/config";
import { pruneRound } from "./pruneRound";
import {
  collectPinnedProtectedOutputs,
  groupHasProtectedTool,
  type PinnedProtectedOutput,
} from "./protectedTools";
import { truncateKeptRoundResults } from "./truncateKeptRoundResults";
import { trimBaseMessagesToBudget } from "./trimBaseMessagesToBudget";

function resolveSummaryOptions(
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

function buildSummaryBridge(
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
 * Prepare the message list for the next provider call within a stateless
 * mid-turn context budget.
 *
 * The guard keeps the caller's `baseMessages` unchanged when possible, compacts
 * older completed tool rounds (pruning or optional rolling summaries), and falls
 * back to truncating kept results and trimming base history so the active turn
 * fits. When compaction changes the prompt, `context.onCompact` is invoked with
 * the resulting {@link ToolContextCompactionInfo}.
 *
 * @param input - Base messages, completed tool rounds and context settings.
 * @returns The prepared messages, estimate, updated summary state and report.
 */
export async function prepareTurnMessages(
  input: PrepareTurnMessagesInput,
): Promise<PrepareTurnMessagesResult> {
  const {
    baseMessages,
    rounds,
    trailingMessages = [],
    toolDefsTokens,
    context,
    chatMaxTokens,
    roundIndex,
    summarize,
  } = input;

  validateToolLoopContext(context, chatMaxTokens);

  const charsPerToken = context.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
  const reserveTokens =
    context.reserveTokens ?? chatMaxTokens + DEFAULT_CONTEXT_RESERVE_TOKENS;
  const effectiveBudget = Math.max(
    1,
    Math.floor(context.contextWindow - reserveTokens),
  );
  const keepRecentRounds =
    context.keepRecentRounds ?? DEFAULT_KEEP_RECENT_ROUNDS;
  const protectedToolNames =
    context.protectedToolNames !== undefined &&
    context.protectedToolNames.length > 0
      ? new Set(context.protectedToolNames)
      : undefined;
  const summaryOptions = resolveSummaryOptions(context.summarize);
  const calibration = Math.min(
    MAX_CALIBRATION,
    Math.max(1, input.calibrationFactor ?? 1),
  );

  const rawEstimate = (messages: readonly ChatCompletionMessageParam[]) =>
    toolDefsTokens + estimateMessagesTokens(messages, undefined, charsPerToken);
  const estimate = (messages: readonly ChatCompletionMessageParam[]) =>
    Math.ceil(rawEstimate(messages) * calibration);

  const verbatim = [
    ...baseMessages,
    ...flattenRounds(rounds),
    ...trailingMessages,
  ];
  const tokensBefore = estimate(verbatim);

  let summaryState = input.summaryState;
  let compactionApplied = false;
  let strategy: ToolContextCompactionInfo["strategy"] = "prune";
  let prunedRounds = 0;
  let summarizedThroughRound: number | null =
    summaryState?.throughRound ?? null;
  let truncatedResults = 0;
  let droppedHistoryMessages = 0;
  let droppedToolRounds = 0;

  if (summaryState === null && tokensBefore <= effectiveBudget) {
    return {
      messages: verbatim,
      estimatedTokens: tokensBefore,
      summaryState: null,
      compactionInfo: null,
    };
  }

  const render = async (keepCount: number): Promise<RenderedTurn> => {
    const split = Math.max(0, rounds.length - keepCount);
    const older = rounds.slice(0, split);
    const recent = rounds.slice(split);

    if (older.length === 0) {
      return {
        base: [...baseMessages],
        summaryBridge: [],
        olderGroups: [],
        kept: recent,
      };
    }

    if (summaryOptions && summarize) {
      const lastOlder = older[older.length - 1];
      const already = summaryState?.throughRound ?? -1;

      if (lastOlder.round > already) {
        try {
          const maxExcerptTokens = Math.max(
            1_024,
            Math.floor(effectiveBudget * 0.4),
          );
          const prompt = buildSummaryPrompt(
            summaryState?.text ?? null,
            older.filter((r) => r.round > already),
            maxExcerptTokens,
            charsPerToken,
          );
          const summaryText = (await summarize(prompt, summaryOptions)).trim();
          if (summaryText.length > 0) {
            summaryState = { throughRound: lastOlder.round, text: summaryText };
            summarizedThroughRound = lastOlder.round;
            compactionApplied = true;
            strategy = "summarize";
          }
        } catch (err) {
          if (input.signal?.aborted) throw new RequestAbortedError();
          getConfiguration().logger.warn(
            { err, round: roundIndex },
            "[tools] Mid-turn summary failed; falling back to pruning",
          );
        }
      }

      if (summaryState) {
        const currentSummary = summaryState;
        const summarized = older.filter(
          (r) => r.round <= currentSummary.throughRound,
        );
        const uncovered = older.filter(
          (r) => r.round > currentSummary.throughRound,
        );
        const pinnedOutputs = collectPinnedProtectedOutputs(
          summarized,
          [...uncovered, ...recent],
          protectedToolNames,
        );

        const bridge = buildSummaryBridge(
          summaryState,
          uncovered.length > 0 ||
            recent.length > 0 ||
            trailingMessages.length > 0,
          pinnedOutputs,
        );
        const olderGroups = uncovered.map((r) =>
          pruneRound(r, charsPerToken, protectedToolNames),
        );
        // The summary bridge replaces every older summarized round, so the
        // prompt changed even when no new model summary was needed.
        compactionApplied = true;
        if (olderGroups.length > 0) {
          prunedRounds = Math.max(prunedRounds, uncovered.length);
          strategy = "prune";
        } else {
          strategy = "summarize";
        }
        return {
          base: [...baseMessages],
          summaryBridge: bridge,
          olderGroups,
          kept: recent,
        };
      }
    }

    const olderGroups = older.map((r) =>
      pruneRound(r, charsPerToken, protectedToolNames),
    );
    prunedRounds = Math.max(prunedRounds, older.length);
    compactionApplied = true;
    strategy = "prune";
    return {
      base: [...baseMessages],
      summaryBridge: [],
      olderGroups,
      kept: recent,
    };
  };

  const buildCandidate = (
    rendered: RenderedTurn,
    keptMessages?: readonly ChatCompletionMessageParam[],
  ): ChatCompletionMessageParam[] => [
    ...rendered.base,
    ...rendered.summaryBridge,
    ...rendered.olderGroups.flat(),
    ...(keptMessages ?? flattenRounds(rendered.kept)),
    ...trailingMessages,
  ];

  let rendered = await render(Math.min(keepRecentRounds, rounds.length));
  let candidate = buildCandidate(rendered);
  let estimated = estimate(candidate);

  // Shrink keepRecentRounds to 1, then fold all rounds.
  while (estimated > effectiveBudget && rendered.kept.length > 1) {
    rendered = await render(1);
    candidate = buildCandidate(rendered);
    estimated = estimate(candidate);
  }

  // Truncate oversized results inside the still-kept round.
  if (estimated > effectiveBudget && rendered.kept.length > 0) {
    const excessRaw = Math.ceil((estimated - effectiveBudget) / calibration);
    const truncated = truncateKeptRoundResults(
      rendered.kept,
      excessRaw,
      charsPerToken,
      protectedToolNames,
    );
    if (truncated.truncatedCount > 0) {
      truncatedResults += truncated.truncatedCount;
      compactionApplied = true;
      strategy = "truncate";
      candidate = buildCandidate(rendered, truncated.messages);
      estimated = estimate(candidate);
    }
  }

  // Fold all remaining rounds.
  if (estimated > effectiveBudget && rendered.kept.length > 0) {
    rendered = await render(0);
    // Any truncation of the previously kept rounds is discarded by folding all.
    truncatedResults = 0;
    candidate = buildCandidate(rendered);
    estimated = estimate(candidate);
  }

  // Last resort for pruned rounds: drop oldest unprotected groups first,
  // falling back to protected groups only when no unprotected groups remain.
  while (estimated > effectiveBudget && rendered.olderGroups.length > 0) {
    const unprotectedIdx = rendered.olderGroups.findIndex(
      (group) => !groupHasProtectedTool(group, protectedToolNames),
    );
    const dropIdx = unprotectedIdx === -1 ? 0 : unprotectedIdx;
    rendered = {
      ...rendered,
      olderGroups: [
        ...rendered.olderGroups.slice(0, dropIdx),
        ...rendered.olderGroups.slice(dropIdx + 1),
      ],
    };
    droppedToolRounds += 1;
    compactionApplied = true;
    strategy = "truncate";
    candidate = buildCandidate(rendered);
    estimated = estimate(candidate);
  }

  // Last resort for base history / giant current user text.
  if (estimated > effectiveBudget) {
    const nonBase = candidate.slice(baseMessages.length);
    const nonBaseRaw =
      toolDefsTokens +
      estimateMessagesTokens(nonBase, undefined, charsPerToken);
    const maxBaseRaw = Math.max(
      64,
      Math.floor(effectiveBudget / calibration) - nonBaseRaw,
    );
    const trimmed = trimBaseMessagesToBudget(
      baseMessages,
      maxBaseRaw,
      charsPerToken,
    );
    if (trimmed.dropped > 0 || trimmed.truncated) {
      droppedHistoryMessages = trimmed.dropped;
      strategy = "truncate";
      compactionApplied = true;
      candidate = [...trimmed.messages, ...nonBase];
      estimated = estimate(candidate);
    }
  }

  let compactionInfo: ToolContextCompactionInfo | null = null;
  if (compactionApplied) {
    compactionInfo = {
      round: roundIndex,
      strategy,
      tokensBefore,
      tokensAfter: estimated,
      effectiveBudget,
      prunedRounds,
      summarizedThroughRound,
      droppedHistoryMessages,
      droppedToolRounds,
      truncatedResults,
    };
    context.onCompact?.(compactionInfo);
  }

  return {
    messages: candidate,
    estimatedTokens: estimated,
    summaryState,
    compactionInfo,
  };
}

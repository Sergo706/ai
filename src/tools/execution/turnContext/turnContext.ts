import { ChatCompletionMessageParam } from "openai/resources";
import {
  PrepareTurnMessagesInput,
  PrepareTurnMessagesResult,
  RenderedTurn,
} from "./types";
import { validateToolLoopContext } from "./validateToolLoopContext";
import { DEFAULT_CHARS_PER_TOKEN, estimateMessagesTokens } from "~~/src/utils";
import {
  DEFAULT_CONTEXT_RESERVE_TOKENS,
  DEFAULT_KEEP_RECENT_ROUNDS,
  flattenRounds,
  MAX_CALIBRATION,
  MAX_SUMMARY_EXCERPT_TOKENS,
  selectInitialKeepCount,
} from "./utils";
import {
  ToolContextCompactionInfo,
  ToolContextSummaryFallbackReason,
} from "~~/src/types";
import { buildSummaryPrompt } from "./buildSummaryPrompt";
import { RequestAbortedError } from "../errors";
import { getConfiguration } from "~~/src/config";
import { pruneRound } from "./pruneRound";
import {
  collectPinnedProtectedOutputs,
  groupHasProtectedTool,
} from "./protectedTools";
import {
  buildCarriedSummaryMessages,
  buildSummaryBridge,
  resolveSummaryOptions,
} from "./summaryBridge";
import { truncateKeptRoundResults } from "./truncateKeptRoundResults";
import { trimBaseMessagesToBudget } from "./trimBaseMessagesToBudget";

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
  let tokensBefore = estimate(verbatim);

  let summaryState = input.summaryState;
  let compactionApplied = false;
  let strategy: ToolContextCompactionInfo["strategy"] = "prune";
  let prunedRounds = 0;
  let summarizedThroughRound: number | null =
    summaryState?.throughRound ?? null;
  let truncatedResults = 0;
  let droppedHistoryMessages = 0;
  let droppedToolRounds = 0;
  let fallbackReason: ToolContextSummaryFallbackReason | undefined;

  if (summaryState === null) {
    if (tokensBefore <= effectiveBudget) {
      return {
        messages: verbatim,
        estimatedTokens: tokensBefore,
        summaryState: null,
        compactionInfo: null,
      };
    }
  } else {
    const carried = summaryState;
    const carriedMessages = buildCarriedSummaryMessages({
      baseMessages,
      rounds,
      trailingMessages,
      summary: carried,
      protectedToolNames,
    });
    const carriedTokens = estimate(carriedMessages);
    if (carriedTokens <= effectiveBudget) {
      return {
        messages: carriedMessages,
        estimatedTokens: carriedTokens,
        summaryState: carried,
        compactionInfo: null,
      };
    }
    tokensBefore = carriedTokens;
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
          const maxExcerptTokens = Math.min(
            MAX_SUMMARY_EXCERPT_TOKENS,
            Math.max(1_024, Math.floor(effectiveBudget * 0.4)),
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
            fallbackReason = undefined;
            compactionApplied = true;
            strategy = "summarize";
          } else {
            fallbackReason = "empty_summary";
            getConfiguration().logger.warn(
              { round: roundIndex },
              "[tools] Mid-turn summary returned empty text; falling back to pruning",
            );
          }
        } catch (err) {
          if (input.signal?.aborted) throw new RequestAbortedError();
          fallbackReason = "provider_error";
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

  const initialKeep = selectInitialKeepCount({
    rounds,
    keepRecentRounds,
    throughRound: summaryState?.throughRound ?? null,
    effectiveBudget,
    charsPerToken,
    calibration,
  });

  let rendered = await render(initialKeep);
  let candidate = buildCandidate(rendered);
  let estimated = estimate(candidate);

  // Step down from an expanded token-budgeted tail to the configured floor first.
  if (estimated > effectiveBudget && rendered.kept.length > keepRecentRounds) {
    rendered = await render(Math.min(keepRecentRounds, rounds.length));
    candidate = buildCandidate(rendered);
    estimated = estimate(candidate);
  }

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
      ...(fallbackReason === undefined ? {} : { fallbackReason }),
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

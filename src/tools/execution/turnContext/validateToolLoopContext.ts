/* eslint-disable @typescript-eslint/restrict-template-expressions */
import { ToolLoopContextOptions } from "~~/src/types";
import {
  DEFAULT_CONTEXT_RESERVE_TOKENS,
  DEFAULT_KEEP_RECENT_ROUNDS,
} from "./utils";

/**
 * Validate mid-turn context settings before a tool loop uses them.
 *
 * Fails fast on impossible budgets so misconfiguration surfaces as a clear
 * `RangeError` instead of a provider request that cannot fit.
 *
 * @param context - Context budget and compaction options to validate.
 * @param chatMaxTokens - Completion token cap used for the default reserve.
 * @throws RangeError If the window, reserve, round count or ratio is invalid.
 */
export function validateToolLoopContext(
  context: ToolLoopContextOptions,
  chatMaxTokens: number,
): void {
  if (!Number.isFinite(context.contextWindow) || context.contextWindow <= 0) {
    throw new RangeError(
      "tools.context.contextWindow must be a positive number.",
    );
  }
  const reserve =
    context.reserveTokens ?? chatMaxTokens + DEFAULT_CONTEXT_RESERVE_TOKENS;
  if (!Number.isFinite(reserve) || reserve < 0) {
    throw new RangeError(
      "tools.context.reserveTokens must be a non-negative number.",
    );
  }
  if (reserve >= context.contextWindow) {
    throw new RangeError(
      `tools.context.reserveTokens (${reserve}) must be smaller than contextWindow (${context.contextWindow}).`,
    );
  }
  const keep = context.keepRecentRounds ?? DEFAULT_KEEP_RECENT_ROUNDS;
  if (!Number.isSafeInteger(keep) || keep < 0) {
    throw new RangeError(
      "tools.context.keepRecentRounds must be a non-negative integer.",
    );
  }
  if (
    context.charsPerToken !== undefined &&
    (!Number.isFinite(context.charsPerToken) || context.charsPerToken <= 0)
  ) {
    throw new RangeError(
      "tools.context.charsPerToken must be a positive number.",
    );
  }
}

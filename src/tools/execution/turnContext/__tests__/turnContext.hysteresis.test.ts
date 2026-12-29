import { describe, expect, it, vi } from "vitest";
import {
  makeLoopContext,
  makeSummarizer,
  makeToolRound,
  makeTurnInput,
  textOfTokens,
  toolPairingViolations,
} from "~~/test/test-utils/tools";
import { buildSummaryPrompt } from "../buildSummaryPrompt";
import { prepareTurnMessages } from "../turnContext";
import type { ToolRoundRecord } from "../types";
import { MAX_SUMMARY_EXCERPT_TOKENS } from "../utils";

describe("prepareTurnMessages — hysteresis & token-budgeted recent tail", () => {
  it("keeps post-summary rounds verbatim with zero summarizer calls while active prompt fits", async () => {
    // 10 older rounds (2,000 tokens each = 20k raw > 10k window), already
    // summarized through round 9, plus 6 new small file-read rounds (300 tokens each).
    const older = Array.from({ length: 10 }, (_, i) =>
      makeToolRound(i, [textOfTokens(2_000, 1, "h")]),
    );
    const recentReads = Array.from({ length: 6 }, (_, i) =>
      makeToolRound(10 + i, [`export const file${String(i)} = ${String(i)};`], {
        name: "fs__read_file",
      }),
    );
    const { summarize } = makeSummarizer("should not be called");
    const onCompact = vi.fn();

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds: [...older, ...recentReads],
        roundIndex: 16,
        summarize,
        summaryState: { throughRound: 9, text: "Built assets and scenes." },
        context: makeLoopContext({
          contextWindow: 10_000,
          keepRecentRounds: 2,
          summarize: true,
          onCompact,
        }),
      }),
    );

    expect(summarize).not.toHaveBeenCalled();
    expect(onCompact).not.toHaveBeenCalled();
    expect(result.compactionInfo).toBe(null);
    expect(result.summaryState).toStrictEqual({
      throughRound: 9,
      text: "Built assets and scenes.",
    });

    const toolTexts = result.messages
      .filter((m) => m.role === "tool")
      .map((m) => m.content);
    expect(toolTexts).toStrictEqual([
      "export const file0 = 0;",
      "export const file1 = 1;",
      "export const file2 = 2;",
      "export const file3 = 3;",
      "export const file4 = 4;",
      "export const file5 = 5;",
    ]);
    expect(toolPairingViolations(result.messages)).toEqual([]);
  });

  it("expands the kept recent tail up to 35% of effectiveBudget when compaction fires", async () => {
    // Rounds 0..2 are huge (4,000 tokens each = 12,000 > 10,000 budget).
    // Rounds 3..7 are 5 small file reads (~300 tokens each = ~1,500 <= 3,500 tail budget).
    // Even with keepRecentRounds: 2, all 5 file reads stay verbatim while rounds 0..2 fold.
    const rounds: ToolRoundRecord[] = [
      makeToolRound(0, [textOfTokens(4_000, 1, "a")]),
      makeToolRound(1, [textOfTokens(4_000, 1, "b")]),
      makeToolRound(2, [textOfTokens(4_000, 1, "c")]),
      makeToolRound(3, [`timeline.ts exports ${"x".repeat(250)}`], {
        name: "fs__read_file",
      }),
      makeToolRound(4, [`Charts.tsx exports ${"y".repeat(250)}`], {
        name: "fs__read_file",
      }),
      makeToolRound(5, [`MapScenes.tsx exports ${"z".repeat(250)}`], {
        name: "fs__read_file",
      }),
      makeToolRound(6, [`ThreeCannon.tsx exports ${"w".repeat(250)}`], {
        name: "fs__read_file",
      }),
      makeToolRound(7, [`Root.tsx exports ${"v".repeat(250)}`], {
        name: "fs__read_file",
      }),
    ];
    const { summarize } = makeSummarizer("Heavy assets built in rounds 1-3.");

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        roundIndex: 8,
        summarize,
        context: makeLoopContext({
          contextWindow: 10_000,
          keepRecentRounds: 2,
          summarize: true,
        }),
      }),
    );

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(result.summaryState).toStrictEqual({
      throughRound: 2,
      text: "Heavy assets built in rounds 1-3.",
    });
    expect(result.compactionInfo).toMatchObject({
      strategy: "summarize",
      summarizedThroughRound: 2,
    });
    const keptToolContents = result.messages
      .filter(
        (m): m is { role: "tool"; tool_call_id: string; content: string } =>
          m.role === "tool" && typeof m.content === "string",
      )
      .map((m) => m.content);
    expect(keptToolContents).toHaveLength(5);
    expect(keptToolContents[0]).toContain("timeline.ts exports");
    expect(keptToolContents[4]).toContain("Root.tsx exports");
    expect(toolPairingViolations(result.messages)).toEqual([]);
  });

  it("caps maxExcerptTokens at MAX_SUMMARY_EXCERPT_TOKENS on very large windows", async () => {
    // 1M context window: 40% would be 400,000 tokens without the 64,000 cap.
    const rounds: ToolRoundRecord[] = [
      makeToolRound(0, [textOfTokens(600_000, 1, "a")]),
      makeToolRound(1, [textOfTokens(300_000, 1, "b")]),
      makeToolRound(2, [textOfTokens(300_000, 1, "c")]),
    ];
    const { summarize, calls } = makeSummarizer("compact summary");

    await prepareTurnMessages(
      makeTurnInput({
        rounds,
        roundIndex: 3,
        summarize,
        context: makeLoopContext({
          contextWindow: 1_000_000,
          keepRecentRounds: 2,
          summarize: true,
        }),
      }),
    );

    expect(MAX_SUMMARY_EXCERPT_TOKENS).toBe(64_000);
    expect(calls[0]?.prompt).toBe(
      buildSummaryPrompt(null, [rounds[0]], 64_000, 1),
    );
  });

  it("steps down from an expanded tail to keepRecentRounds when the expanded tail still overflows", async () => {
    // effectiveBudget = 2,000 (tailBudget = 700).
    // Round 0: 1,500 tokens (large base prompt makes expanded tail tight).
    // Rounds 1..3: 200 tokens each (tailBudget 700 fits rounds 1..3 -> keepCount=3).
    // A large summary return (1,400 tokens) + base (~200) + rounds 1..3 (~700) = 2,300 > 2,000,
    // forcing step-down to keepRecentRounds=2 (summarizing round 1 too).
    const rounds: ToolRoundRecord[] = [
      makeToolRound(0, [textOfTokens(1_500, 1, "a")]),
      makeToolRound(1, [textOfTokens(160, 1, "b")]),
      makeToolRound(2, [textOfTokens(160, 1, "c")]),
      makeToolRound(3, [textOfTokens(160, 1, "d")]),
    ];
    const { summarize } = makeSummarizer(
      textOfTokens(1_350, 1, "s"),
      textOfTokens(1_100, 1, "m"),
    );

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        roundIndex: 4,
        summarize,
        context: makeLoopContext({
          contextWindow: 2_000,
          keepRecentRounds: 2,
          summarize: true,
        }),
      }),
    );

    expect(summarize).toHaveBeenCalledTimes(2);
    expect(result.summaryState?.throughRound).toBe(1);
    expect(result.estimatedTokens).toBeLessThanOrEqual(2_000);
    expect(toolPairingViolations(result.messages)).toEqual([]);
  });
});

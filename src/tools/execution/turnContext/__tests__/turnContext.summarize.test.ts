import type { ChatCompletionMessageParam } from "openai/resources";
import { describe, expect, it, vi } from "vitest";
import { estimateMessagesTokens } from "~/utils/messageTokens";
import { libLog } from "~~/test/test-utils/logger";
import {
  makeBaseMessages,
  makeLoopContext,
  makeSummarizer,
  makeToolRound,
  makeTurnInput,
  textOfTokens,
  toolPairingViolations,
} from "~~/test/test-utils/tools";
import { RequestAbortedError } from "../../errors";
import { buildSummaryPrompt } from "../buildSummaryPrompt";
import { pruneRound } from "../pruneRound";
import { prepareTurnMessages } from "../turnContext";
import type { ToolRoundRecord } from "../types";
import { flattenRounds } from "../utils";

/**
 * The model-backed rolling summary path. The summarizer is the paid LLM call,
 * so it is the only thing replaced; everything around it runs for real.
 */

const NOTE =
  "[System Note: Continue the task above using the working summary and the verbatim tool rounds below.]";

const raw = (messages: readonly ChatCompletionMessageParam[]) =>
  estimateMessagesTokens(messages, undefined, 1);

function bigRounds(count: number, size = 2_000): ToolRoundRecord[] {
  return Array.from({ length: count }, (_, i) =>
    makeToolRound(i, [textOfTokens(size, 1, String.fromCharCode(97 + i))]),
  );
}

function bridge(
  throughRound: number,
  text: string,
): ChatCompletionMessageParam {
  return {
    role: "assistant",
    content: `[Mid-turn working summary through round ${String(throughRound + 1)}]\n${text}`,
  };
}

function overBudget(rounds: readonly ToolRoundRecord[]) {
  return raw([...makeBaseMessages(), ...flattenRounds(rounds)]) - 1;
}

describe("prepareTurnMessages — first summary", () => {
  it("summarizes rounds older than keepRecentRounds and bridges them", async () => {
    const rounds = bigRounds(3);
    const budget = 5_000;
    const { summarize, calls } = makeSummarizer("  facts  ");
    const onCompact = vi.fn();

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        roundIndex: 3,
        summarize,
        context: makeLoopContext({
          contextWindow: budget,
          summarize: true,
          onCompact,
        }),
      }),
    );

    expect(calls).toStrictEqual([
      {
        prompt: buildSummaryPrompt(null, [rounds[0]], 2_000, 1),
        options: { maxTokens: 2_048, temperature: 0.2 },
      },
    ]);
    const expected: ChatCompletionMessageParam[] = [
      ...makeBaseMessages(),
      bridge(0, "facts"),
      { role: "user", content: NOTE },
      ...flattenRounds(rounds.slice(1)),
    ];
    const info = {
      round: 3,
      strategy: "summarize",
      tokensBefore: raw([...makeBaseMessages(), ...flattenRounds(rounds)]),
      tokensAfter: raw(expected),
      effectiveBudget: budget,
      prunedRounds: 0,
      summarizedThroughRound: 0,
      droppedHistoryMessages: 0,
      droppedToolRounds: 0,
      truncatedResults: 0,
    };
    expect(result).toStrictEqual({
      messages: expected,
      estimatedTokens: raw(expected),
      summaryState: { throughRound: 0, text: "facts" },
      compactionInfo: info,
    });
    expect(onCompact).toHaveBeenCalledWith(info);
    expect(toolPairingViolations(result.messages)).toEqual([]);
  });

  it("sizes the excerpt budget at 40% of the effective budget, never below 1024", async () => {
    const rounds = bigRounds(3, 20_000);
    const { summarize, calls } = makeSummarizer("s");

    await prepareTurnMessages(
      makeTurnInput({
        rounds,
        summarize,
        context: makeLoopContext({ contextWindow: 50_000, summarize: true }),
      }),
    );
    expect(calls[0]?.prompt).toBe(
      buildSummaryPrompt(null, [rounds[0]], 20_000, 1),
    );
  });

  it("forwards explicit summary options, including the model override", async () => {
    const rounds = bigRounds(3);
    const { summarize, calls } = makeSummarizer("s");

    await prepareTurnMessages(
      makeTurnInput({
        rounds,
        summarize,
        context: makeLoopContext({
          contextWindow: overBudget(rounds),
          summarize: { maxTokens: 500, temperature: 0.7, model: "cheap" },
        }),
      }),
    );

    expect(calls[0]?.options).toStrictEqual({
      maxTokens: 500,
      temperature: 0.7,
      model: "cheap",
    });
  });

  it("fills unset summary options with defaults and omits the model key", async () => {
    const rounds = bigRounds(3);
    const { summarize, calls } = makeSummarizer("s");

    await prepareTurnMessages(
      makeTurnInput({
        rounds,
        summarize,
        context: makeLoopContext({
          contextWindow: overBudget(rounds),
          summarize: {},
        }),
      }),
    );

    expect(calls[0]?.options).toStrictEqual({
      maxTokens: 2_048,
      temperature: 0.2,
    });
  });

  it("does not call the summarizer when summarize is disabled", async () => {
    const rounds = bigRounds(3);
    const { summarize } = makeSummarizer("s");

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        summarize,
        context: makeLoopContext({
          contextWindow: overBudget(rounds),
          summarize: false,
        }),
      }),
    );

    expect(summarize).not.toHaveBeenCalled();
    expect(result.compactionInfo?.strategy).toBe("prune");
  });

  it("prunes instead when summarize is enabled but no summarizer is wired", async () => {
    const rounds = bigRounds(3);

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        context: makeLoopContext({
          contextWindow: overBudget(rounds),
          summarize: true,
        }),
      }),
    );

    expect(result.messages).toStrictEqual([
      ...makeBaseMessages(),
      ...pruneRound(rounds[0], 1),
      ...flattenRounds(rounds.slice(1)),
    ]);
    expect(result.summaryState).toBe(null);
  });
});

describe("prepareTurnMessages — rolling summary", () => {
  it("folds only rounds newer than the carried summary into the next one", async () => {
    const rounds = bigRounds(4);
    const { summarize, calls } = makeSummarizer("merged");

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        summarize,
        summaryState: { throughRound: 0, text: "old" },
        context: makeLoopContext({ contextWindow: 6_000, summarize: true }),
      }),
    );

    expect(calls).toStrictEqual([
      {
        prompt: buildSummaryPrompt("old", [rounds[1]], 2_400, 1),
        options: { maxTokens: 2_048, temperature: 0.2 },
      },
    ]);
    expect(result.summaryState).toStrictEqual({
      throughRound: 1,
      text: "merged",
    });
    expect(result.messages).toStrictEqual([
      ...makeBaseMessages(),
      bridge(1, "merged"),
      { role: "user", content: NOTE },
      ...flattenRounds(rounds.slice(2)),
    ]);
    expect(result.compactionInfo).toMatchObject({
      strategy: "summarize",
      summarizedThroughRound: 1,
    });
  });

  it("reuses a summary that already covers every older round without calling the model", async () => {
    const rounds = bigRounds(3, 50);
    const { summarize } = makeSummarizer("unused");
    const onCompact = vi.fn();

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        roundIndex: 3,
        summarize,
        summaryState: { throughRound: 0, text: "known" },
        context: makeLoopContext({ summarize: true, onCompact }),
      }),
    );

    const expected: ChatCompletionMessageParam[] = [
      ...makeBaseMessages(),
      bridge(0, "known"),
      { role: "user", content: NOTE },
      ...flattenRounds(rounds.slice(1)),
    ];
    expect(summarize).not.toHaveBeenCalled();
    expect(result.messages).toStrictEqual(expected);
    expect(result.summaryState).toStrictEqual({
      throughRound: 0,
      text: "known",
    });
    // The prompt differs from the verbatim transcript, so the change is reported.
    const info = {
      round: 3,
      strategy: "summarize",
      tokensBefore: raw([...makeBaseMessages(), ...flattenRounds(rounds)]),
      tokensAfter: raw(expected),
      effectiveBudget: 100_000,
      prunedRounds: 0,
      summarizedThroughRound: 0,
      droppedHistoryMessages: 0,
      droppedToolRounds: 0,
      truncatedResults: 0,
    };
    expect(result.compactionInfo).toStrictEqual(info);
    expect(onCompact).toHaveBeenCalledWith(info);
  });

  it("keeps folding rounds into the summary until the prompt fits", async () => {
    const rounds = bigRounds(3);
    const { summarize, calls } = makeSummarizer("s1", "s2", "s3");

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        summarize,
        context: makeLoopContext({ contextWindow: 200, summarize: true }),
      }),
    );

    expect(calls.map((call) => call.prompt)).toStrictEqual([
      buildSummaryPrompt(null, [rounds[0]], 1_024, 1),
      buildSummaryPrompt("s1", [rounds[1]], 1_024, 1),
      buildSummaryPrompt("s2", [rounds[2]], 1_024, 1),
    ]);
    // Nothing follows the bridge, so no continuation note is added.
    expect(result.messages).toStrictEqual([
      ...makeBaseMessages(),
      bridge(2, "s3"),
    ]);
    expect(result.summaryState).toStrictEqual({ throughRound: 2, text: "s3" });
    expect(result.compactionInfo).toMatchObject({
      strategy: "summarize",
      summarizedThroughRound: 2,
      truncatedResults: 0,
    });
    expect(result.estimatedTokens).toBeLessThanOrEqual(200);
  });

  it("adds the continuation note when only trailing messages follow the bridge", async () => {
    const rounds = bigRounds(2);
    const trailing: ChatCompletionMessageParam[] = [
      { role: "system", content: "answer now" },
    ];
    const { summarize } = makeSummarizer("all");

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        summarize,
        trailingMessages: trailing,
        context: makeLoopContext({
          contextWindow: 300,
          summarize: true,
          keepRecentRounds: 0,
        }),
      }),
    );

    expect(result.messages).toStrictEqual([
      ...makeBaseMessages(),
      bridge(1, "all"),
      { role: "user", content: NOTE },
      ...trailing,
    ]);
  });
});

describe("prepareTurnMessages — summary failures", () => {
  it("falls back to pruning when the summary comes back blank", async () => {
    const rounds = bigRounds(3);
    const { summarize } = makeSummarizer("   \n ");

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        summarize,
        context: makeLoopContext({
          contextWindow: overBudget(rounds),
          summarize: true,
        }),
      }),
    );

    expect(result.messages).toStrictEqual([
      ...makeBaseMessages(),
      ...pruneRound(rounds[0], 1),
      ...flattenRounds(rounds.slice(1)),
    ]);
    expect(result.summaryState).toBe(null);
    expect(result.compactionInfo).toMatchObject({
      strategy: "prune",
      prunedRounds: 1,
      summarizedThroughRound: null,
    });
    expect(libLog.warn).not.toHaveBeenCalled();
  });

  it("logs and falls back to pruning when the summary call throws", async () => {
    const rounds = bigRounds(3);
    const failure = new Error("provider down");
    const { summarize } = makeSummarizer(failure);

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        roundIndex: 7,
        summarize,
        signal: new AbortController().signal,
        context: makeLoopContext({
          contextWindow: overBudget(rounds),
          summarize: true,
        }),
      }),
    );

    expect(libLog.warn).toHaveBeenCalledWith(
      { err: failure, round: 7 },
      "[tools] Mid-turn summary failed; falling back to pruning",
    );
    expect(result.messages).toStrictEqual([
      ...makeBaseMessages(),
      ...pruneRound(rounds[0], 1),
      ...flattenRounds(rounds.slice(1)),
    ]);
    expect(result.summaryState).toBe(null);
  });

  it("rethrows as RequestAbortedError when the turn was aborted", async () => {
    const rounds = bigRounds(3);
    const controller = new AbortController();
    const onCompact = vi.fn();
    const summarize = vi.fn(async () => {
      controller.abort();
      throw new Error("aborted fetch");
    });

    await expect(
      prepareTurnMessages(
        makeTurnInput({
          rounds,
          summarize,
          signal: controller.signal,
          context: makeLoopContext({
            contextWindow: overBudget(rounds),
            summarize: true,
            onCompact,
          }),
        }),
      ),
    ).rejects.toThrow(RequestAbortedError);
    expect(onCompact).not.toHaveBeenCalled();
    expect(libLog.warn).not.toHaveBeenCalled();
  });

  it("keeps the old summary and prunes uncovered rounds when an update fails", async () => {
    const rounds = bigRounds(4);
    const { summarize } = makeSummarizer(new Error("flaky"));

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        summarize,
        summaryState: { throughRound: 0, text: "old" },
        context: makeLoopContext({ contextWindow: 6_000, summarize: true }),
      }),
    );

    expect(result.messages).toStrictEqual([
      ...makeBaseMessages(),
      bridge(0, "old"),
      { role: "user", content: NOTE },
      ...pruneRound(rounds[1], 1),
      ...flattenRounds(rounds.slice(2)),
    ]);
    expect(result.summaryState).toStrictEqual({ throughRound: 0, text: "old" });
    expect(result.compactionInfo).toMatchObject({
      strategy: "prune",
      prunedRounds: 1,
      summarizedThroughRound: 0,
    });
    expect(toolPairingViolations(result.messages)).toEqual([]);
  });
});

import type { ChatCompletionMessageParam } from "openai/resources";
import { describe, expect, it, vi } from "vitest";
import { estimateMessagesTokens } from "~/utils/messageTokens";
import { truncateTextByTokens } from "~/utils/truncateTextByTokens";
import {
  makeBaseMessages,
  makeLoopContext,
  makeToolRound,
  makeTurnInput,
  textOfTokens,
  toolPairingViolations,
} from "~~/test/test-utils/tools";
import { pruneRound } from "../pruneRound";
import { prepareTurnMessages } from "../turnContext";
import { flattenRounds } from "../utils";

const raw = (messages: readonly ChatCompletionMessageParam[]) =>
  estimateMessagesTokens(messages, undefined, 1);

describe("prepareTurnMessages — truncating kept results", () => {
  it("truncates the still-kept round instead of dropping it when that is enough", async () => {
    const base = makeBaseMessages();
    const result = textOfTokens(2_000, 1, "r");
    const rounds = [makeToolRound(0, [result])];
    const verbatim = [...base, ...flattenRounds(rounds)];
    const budget = 900;
    const onCompact = vi.fn();

    const prepared = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        roundIndex: 1,
        context: makeLoopContext({ contextWindow: budget, onCompact }),
      }),
    );

    const capped = truncateTextByTokens(result, 858, {
      charsPerToken: 1,
      label: "search",
    }).text;
    const expected = [
      ...base,
      rounds[0].assistantMessage,
      {
        role: "tool" as const,
        tool_call_id: "call_0_0",
        content: capped,
      },
    ];
    const info = {
      round: 1,
      strategy: "truncate",
      tokensBefore: raw(verbatim),
      tokensAfter: raw(expected),
      effectiveBudget: budget,
      prunedRounds: 0,
      summarizedThroughRound: null,
      droppedHistoryMessages: 0,
      droppedToolRounds: 0,
      truncatedResults: 1,
    };

    expect(prepared).toStrictEqual({
      messages: expected,
      estimatedTokens: raw(expected),
      summaryState: null,
      compactionInfo: info,
    });
    expect(onCompact).toHaveBeenCalledWith(info);
    expect(toolPairingViolations(prepared.messages)).toEqual([]);
  });

  it("keeps trailing messages after truncating a kept round", async () => {
    const rounds = [makeToolRound(0, [textOfTokens(2_000, 1, "r")])];
    const trailing: ChatCompletionMessageParam[] = [
      { role: "system", content: "answer now" },
    ];
    const verbatim = [
      ...makeBaseMessages(),
      ...flattenRounds(rounds),
      ...trailing,
    ];
    // Leave room for the trailing message but not the full kept result.
    const budget =
      raw([...makeBaseMessages(), ...flattenRounds(rounds)]) -
      1 +
      raw(trailing);

    const prepared = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        trailingMessages: trailing,
        context: makeLoopContext({ contextWindow: budget }),
      }),
    );

    expect(prepared.compactionInfo?.strategy).toBe("truncate");
    expect(prepared.messages.at(-1)).toBe(trailing[0]);
    expect(prepared.estimatedTokens).toBeLessThanOrEqual(budget);
    expect(raw(verbatim)).toBeGreaterThan(budget);
  });
});

describe("prepareTurnMessages — folding and dropping rounds", () => {
  it("folds all rounds, clears a discarded truncation and drops oldest groups as a last resort", async () => {
    const base = makeBaseMessages();
    const rounds = [
      makeToolRound(0, [textOfTokens(2_000, 1, "a")]),
      makeToolRound(1, [textOfTokens(2_000, 1, "b")]),
    ];
    const verbatim = [...base, ...flattenRounds(rounds)];
    const budget = 340;
    const onCompact = vi.fn();

    const prepared = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        roundIndex: 2,
        context: makeLoopContext({ contextWindow: budget, onCompact }),
      }),
    );

    const expected = [...base, ...pruneRound(rounds[1], 1)];
    const info = {
      round: 2,
      strategy: "truncate",
      tokensBefore: raw(verbatim),
      tokensAfter: raw(expected),
      effectiveBudget: budget,
      prunedRounds: 2,
      summarizedThroughRound: null,
      droppedHistoryMessages: 0,
      droppedToolRounds: 1,
      truncatedResults: 0,
    };

    expect(prepared).toStrictEqual({
      messages: expected,
      estimatedTokens: raw(expected),
      summaryState: null,
      compactionInfo: info,
    });
    expect(onCompact).toHaveBeenCalledWith(info);
    expect(toolPairingViolations(prepared.messages)).toEqual([]);
  });

  it("drops oldest pruned groups one by one until the prompt fits", async () => {
    const rounds = [
      makeToolRound(0, [textOfTokens(200, 1, "a")]),
      makeToolRound(1, [textOfTokens(200, 1, "b")]),
      makeToolRound(2, [textOfTokens(200, 1, "c")]),
    ];
    const pruned = rounds.map((round) => pruneRound(round, 1));
    // Keep only the last pruned round: base(19) + 181 = 200 tokens.
    const budget = raw([...makeBaseMessages(), ...pruned[2]]);

    const prepared = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        context: makeLoopContext({
          contextWindow: budget,
          keepRecentRounds: 0,
        }),
      }),
    );

    expect(prepared).toStrictEqual({
      messages: [...makeBaseMessages(), ...pruned[2]],
      estimatedTokens: budget,
      summaryState: null,
      compactionInfo: {
        round: 0,
        strategy: "truncate",
        tokensBefore: raw([...makeBaseMessages(), ...flattenRounds(rounds)]),
        tokensAfter: budget,
        effectiveBudget: budget,
        prunedRounds: 3,
        summarizedThroughRound: null,
        droppedHistoryMessages: 0,
        droppedToolRounds: 2,
        truncatedResults: 0,
      },
    });
  });
});

describe("prepareTurnMessages — trimming base messages", () => {
  it("drops oldest base history and keeps trailing messages", async () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "system", content: "sys" },
      { role: "user", content: textOfTokens(500, 1, "o") },
      { role: "user", content: "q" },
    ];
    const trailing: ChatCompletionMessageParam[] = [
      { role: "system", content: "answer now" },
    ];

    const prepared = await prepareTurnMessages(
      makeTurnInput({
        baseMessages: base,
        trailingMessages: trailing,
        context: makeLoopContext({ contextWindow: 40 }),
      }),
    );

    expect(prepared.messages).toStrictEqual([base[0], base[2], trailing[0]]);
    expect(prepared.compactionInfo).toMatchObject({
      strategy: "truncate",
      droppedHistoryMessages: 1,
      droppedToolRounds: 0,
      truncatedResults: 0,
    });
  });

  it("truncates a giant current user prompt when history is already gone", async () => {
    const question = textOfTokens(1_000, 1, "q");
    const base: ChatCompletionMessageParam[] = [
      { role: "system", content: "sys" },
      { role: "user", content: question },
    ];
    const budget = 300;
    const expectedText = truncateTextByTokens(question, 289, {
      charsPerToken: 1,
      label: "user prompt",
    }).text;

    const prepared = await prepareTurnMessages(
      makeTurnInput({
        baseMessages: base,
        context: makeLoopContext({ contextWindow: budget }),
      }),
    );

    const expected: ChatCompletionMessageParam[] = [
      base[0],
      { role: "user", content: expectedText },
    ];
    expect(prepared).toStrictEqual({
      messages: expected,
      estimatedTokens: raw(expected),
      summaryState: null,
      compactionInfo: {
        round: 0,
        strategy: "truncate",
        tokensBefore: raw(base),
        tokensAfter: raw(expected),
        effectiveBudget: budget,
        prunedRounds: 0,
        summarizedThroughRound: null,
        droppedHistoryMessages: 0,
        droppedToolRounds: 0,
        truncatedResults: 0,
      },
    });
    expect(prepared.estimatedTokens).toBeLessThanOrEqual(budget);
  });
});

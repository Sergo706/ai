import type { ChatCompletionMessageParam } from "openai/resources";
import { describe, expect, it, vi } from "vitest";
import { estimateMessagesTokens } from "~/utils/messageTokens";
import {
  makeBaseMessages,
  makeLoopContext,
  makeToolRound,
  makeTurnInput,
  textOfTokens,
  toolPairingViolations,
} from "~~/test/test-utils/tools";
import { prepareTurnMessages } from "../turnContext";
import { pruneRound } from "../pruneRound";
import { flattenRounds } from "../utils";

/**
 * The deterministic (observation-masking) path. All sizes use 1 char/token,
 * so every budget below is an exact boundary: `budget` fits, `budget - 1`
 * forces the next tier.
 */

const raw = (messages: readonly ChatCompletionMessageParam[], defs = 0) =>
  defs + estimateMessagesTokens(messages, undefined, 1);

function bigRounds(count: number, size = 2_000) {
  return Array.from({ length: count }, (_, i) =>
    makeToolRound(i, [textOfTokens(size, 1, String.fromCharCode(97 + i))]),
  );
}

describe("prepareTurnMessages — fast path", () => {
  it("returns the verbatim prompt untouched when it fits exactly", async () => {
    const base = makeBaseMessages();
    const rounds = bigRounds(2, 100);
    const trailing: ChatCompletionMessageParam[] = [
      { role: "system", content: "final" },
    ];
    const verbatim = [...base, ...flattenRounds(rounds), ...trailing];
    const onCompact = vi.fn();

    const result = await prepareTurnMessages(
      makeTurnInput({
        baseMessages: base,
        rounds,
        trailingMessages: trailing,
        context: makeLoopContext({
          contextWindow: raw(verbatim),
          onCompact,
        }),
      }),
    );

    expect(result).toStrictEqual({
      messages: verbatim,
      estimatedTokens: raw(verbatim),
      summaryState: null,
      compactionInfo: null,
    });
    expect(onCompact).not.toHaveBeenCalled();
  });

  it("includes tool definition tokens in the estimate", async () => {
    const rounds = bigRounds(1, 10);
    const verbatim = [...makeBaseMessages(), ...flattenRounds(rounds)];

    const result = await prepareTurnMessages(
      makeTurnInput({ rounds, toolDefsTokens: 250 }),
    );

    expect(result.estimatedTokens).toBe(raw(verbatim) + 250);
  });

  it("compacts when only the tool definitions push the prompt over budget", async () => {
    const rounds = bigRounds(3);
    const verbatim = [...makeBaseMessages(), ...flattenRounds(rounds)];

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        toolDefsTokens: 1,
        context: makeLoopContext({ contextWindow: raw(verbatim) }),
      }),
    );

    expect(result.compactionInfo?.tokensBefore).toBe(raw(verbatim) + 1);
    expect(result.compactionInfo?.strategy).toBe("prune");
  });

  it("uses the default 3.6 chars/token ratio when none is configured", async () => {
    const rounds = bigRounds(1, 100);
    const verbatim = [...makeBaseMessages(), ...flattenRounds(rounds)];

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        context: { contextWindow: 100_000, reserveTokens: 0 },
      }),
    );

    expect(result.estimatedTokens).toBe(
      estimateMessagesTokens(verbatim, undefined, 3.6),
    );
  });

  it("returns the base messages plus trailing messages when no rounds ran", async () => {
    const trailing: ChatCompletionMessageParam[] = [
      { role: "system", content: "final" },
    ];
    const result = await prepareTurnMessages(
      makeTurnInput({ trailingMessages: trailing }),
    );
    expect(result.messages).toStrictEqual([...makeBaseMessages(), ...trailing]);
  });

  it("validates the context before doing any work", async () => {
    await expect(
      prepareTurnMessages(
        makeTurnInput({ context: { contextWindow: 0, reserveTokens: 0 } }),
      ),
    ).rejects.toThrow(
      new RangeError("tools.context.contextWindow must be a positive number."),
    );
  });
});

describe("prepareTurnMessages — calibration", () => {
  it("multiplies the raw estimate by the calibration factor, rounding up", async () => {
    const rounds = bigRounds(1, 101);
    const verbatim = [...makeBaseMessages(), ...flattenRounds(rounds)];

    const result = await prepareTurnMessages(
      makeTurnInput({ rounds, calibrationFactor: 1.5 }),
    );

    expect(result.estimatedTokens).toBe(Math.ceil(raw(verbatim) * 1.5));
  });

  it.each([
    [0.2, 1],
    [1, 1],
    [9, 2.5],
  ])("clamps calibrationFactor=%s to %s", async (factor, applied) => {
    const rounds = bigRounds(1, 100);
    const verbatim = [...makeBaseMessages(), ...flattenRounds(rounds)];

    const result = await prepareTurnMessages(
      makeTurnInput({ rounds, calibrationFactor: factor }),
    );

    expect(result.estimatedTokens).toBe(Math.ceil(raw(verbatim) * applied));
  });

  it("compacts a prompt that fits raw but not after calibration", async () => {
    const rounds = bigRounds(3);
    const verbatim = [...makeBaseMessages(), ...flattenRounds(rounds)];
    const budget = raw(verbatim) + 10;

    const uncalibrated = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        context: makeLoopContext({ contextWindow: budget }),
      }),
    );
    expect(uncalibrated.compactionInfo).toBe(null);

    const calibrated = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        calibrationFactor: 1.2,
        context: makeLoopContext({ contextWindow: budget }),
      }),
    );
    expect(calibrated.compactionInfo).toMatchObject({
      strategy: "prune",
      tokensBefore: Math.ceil(raw(verbatim) * 1.2),
      prunedRounds: 1,
    });
    expect(calibrated.estimatedTokens).toBeLessThanOrEqual(budget);
  });
});

describe("prepareTurnMessages — pruning older rounds", () => {
  it("prunes rounds older than keepRecentRounds once one token over budget", async () => {
    const base = makeBaseMessages();
    const rounds = bigRounds(3);
    const verbatim = [...base, ...flattenRounds(rounds)];
    const expected = [
      ...base,
      ...pruneRound(rounds[0], 1),
      ...flattenRounds(rounds.slice(1)),
    ];
    const onCompact = vi.fn();
    const budget = raw(verbatim) - 1;

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        roundIndex: 3,
        context: makeLoopContext({ contextWindow: budget, onCompact }),
      }),
    );

    const info = {
      round: 3,
      strategy: "prune",
      tokensBefore: raw(verbatim),
      tokensAfter: raw(expected),
      effectiveBudget: budget,
      prunedRounds: 1,
      summarizedThroughRound: null,
      droppedHistoryMessages: 0,
      droppedToolRounds: 0,
      truncatedResults: 0,
    };
    expect(result).toStrictEqual({
      messages: expected,
      estimatedTokens: raw(expected),
      summaryState: null,
      compactionInfo: info,
    });
    expect(onCompact).toHaveBeenCalledTimes(1);
    expect(onCompact).toHaveBeenCalledWith(info);
    expect(toolPairingViolations(result.messages)).toEqual([]);
  });

  it("shrinks to one kept round when keeping two does not fit", async () => {
    const base = makeBaseMessages();
    const rounds = bigRounds(3);
    const keepTwo = [
      ...base,
      ...pruneRound(rounds[0], 1),
      ...flattenRounds(rounds.slice(1)),
    ];
    const keepOne = [
      ...base,
      ...pruneRound(rounds[0], 1),
      ...pruneRound(rounds[1], 1),
      ...flattenRounds(rounds.slice(2)),
    ];
    const budget = raw(keepOne);
    expect(raw(keepTwo)).toBeGreaterThan(budget);

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        context: makeLoopContext({ contextWindow: budget }),
      }),
    );

    expect(result.messages).toStrictEqual(keepOne);
    expect(result.estimatedTokens).toBe(budget);
    expect(result.compactionInfo).toMatchObject({
      strategy: "prune",
      prunedRounds: 2,
      truncatedResults: 0,
      droppedToolRounds: 0,
    });
  });

  it("defaults keepRecentRounds to 2", async () => {
    const rounds = bigRounds(4);
    const verbatim = [...makeBaseMessages(), ...flattenRounds(rounds)];

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        context: makeLoopContext({ contextWindow: raw(verbatim) - 1 }),
      }),
    );

    expect(result.messages).toStrictEqual([
      ...makeBaseMessages(),
      ...pruneRound(rounds[0], 1),
      ...pruneRound(rounds[1], 1),
      ...flattenRounds(rounds.slice(2)),
    ]);
    expect(result.compactionInfo?.prunedRounds).toBe(2);
  });

  it("prunes every round when keepRecentRounds is 0", async () => {
    const rounds = bigRounds(2);
    const verbatim = [...makeBaseMessages(), ...flattenRounds(rounds)];

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        context: makeLoopContext({
          contextWindow: raw(verbatim) - 1,
          keepRecentRounds: 0,
        }),
      }),
    );

    expect(result.messages).toStrictEqual([
      ...makeBaseMessages(),
      ...pruneRound(rounds[0], 1),
      ...pruneRound(rounds[1], 1),
    ]);
    expect(result.compactionInfo?.prunedRounds).toBe(2);
  });

  it("keeps trailing messages after the compacted rounds", async () => {
    const rounds = bigRounds(3);
    const trailing: ChatCompletionMessageParam[] = [
      { role: "system", content: "answer now" },
    ];
    const verbatim = [
      ...makeBaseMessages(),
      ...flattenRounds(rounds),
      ...trailing,
    ];

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        trailingMessages: trailing,
        context: makeLoopContext({ contextWindow: raw(verbatim) - 1 }),
      }),
    );

    expect(result.messages.at(-1)).toBe(trailing[0]);
    expect(result.messages).toStrictEqual([
      ...makeBaseMessages(),
      ...pruneRound(rounds[0], 1),
      ...flattenRounds(rounds.slice(1)),
      ...trailing,
    ]);
  });

  it("derives the budget from the default reserve (chatMaxTokens + 8192)", async () => {
    const rounds = bigRounds(3, 5_000);

    const result = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        chatMaxTokens: 1_000,
        context: { contextWindow: 20_000, charsPerToken: 1 },
      }),
    );

    expect(result.compactionInfo?.effectiveBudget).toBe(20_000 - 9_192);
  });

  it("never sends tool results without their tool calls", async () => {
    const rounds = [
      makeToolRound(0, [textOfTokens(900), "small", textOfTokens(700)]),
      makeToolRound(1, [textOfTokens(1_500)]),
      makeToolRound(2, ["x", textOfTokens(1_200)]),
    ];
    const verbatim = [...makeBaseMessages(), ...flattenRounds(rounds)];

    for (const delta of [1, 1_000, 2_500, 3_500]) {
      const result = await prepareTurnMessages(
        makeTurnInput({
          rounds,
          context: makeLoopContext({ contextWindow: raw(verbatim) - delta }),
        }),
      );
      expect(toolPairingViolations(result.messages)).toEqual([]);
    }
  });

  it("does not mutate the caller's messages or rounds", async () => {
    const base = makeBaseMessages();
    const rounds = bigRounds(3);
    const baseSnapshot = structuredClone(base);
    const roundsSnapshot = structuredClone(rounds);

    await prepareTurnMessages(
      makeTurnInput({
        baseMessages: base,
        rounds,
        context: makeLoopContext({ contextWindow: 500 }),
      }),
    );

    expect(base).toStrictEqual(baseSnapshot);
    expect(rounds).toStrictEqual(roundsSnapshot);
  });
});

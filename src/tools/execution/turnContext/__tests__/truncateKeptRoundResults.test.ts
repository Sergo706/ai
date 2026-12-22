import { describe, expect, it } from "vitest";
import { estimateTextTokens } from "~/utils/messageTokens";
import { truncateTextByTokens } from "~/utils/truncateTextByTokens";
import { makeToolRound, textOfTokens } from "~~/test/test-utils/tools";
import { truncateKeptRoundResults } from "../truncateKeptRoundResults";
import {
  contentText,
  flattenRounds,
  MIN_TRUNCATED_TOOL_TOKENS,
} from "../utils";

function expectedCap(raw: string, target: number, label = "search"): string {
  return truncateTextByTokens(raw, target, { charsPerToken: 1, label }).text;
}

describe("truncateKeptRoundResults", () => {
  it(`never shrinks results at or below ${String(MIN_TRUNCATED_TOOL_TOKENS)} tokens`, () => {
    expect(MIN_TRUNCATED_TOOL_TOKENS).toBe(128);
    const rounds = [makeToolRound(0, [textOfTokens(128), "small"])];

    const out = truncateKeptRoundResults(rounds, 10_000, 1);

    expect(out.truncatedCount).toBe(0);
    expect(out.messages).toStrictEqual(flattenRounds(rounds));
  });

  it("leaves everything untouched when there is no excess", () => {
    const rounds = [makeToolRound(0, [textOfTokens(1_000)])];

    const out = truncateKeptRoundResults(rounds, 0, 1);

    expect(out.truncatedCount).toBe(0);
    expect(out.messages[1]).toBe(rounds[0]?.toolMessages[0]?.message);
  });

  it("treats a negative excess as zero", () => {
    const rounds = [makeToolRound(0, [textOfTokens(1_000)])];
    const out = truncateKeptRoundResults(rounds, -500, 1);
    expect(out.truncatedCount).toBe(0);
    expect(out.messages).toStrictEqual(flattenRounds(rounds));
  });

  it("shrinks results in proportion to their reducible size", () => {
    // Reducible: 1000 and 500 (total 1500). Excess 750 -> ratio 0.5.
    const big = textOfTokens(1_128, 1, "B");
    const mid = textOfTokens(628, 1, "M");
    const rounds = [makeToolRound(0, [big, mid])];

    const out = truncateKeptRoundResults(rounds, 750, 1);

    expect(out.truncatedCount).toBe(2);
    expect(out.messages).toStrictEqual([
      rounds[0]?.assistantMessage,
      {
        role: "tool",
        tool_call_id: "call_0_0",
        content: expectedCap(big, 628),
      },
      {
        role: "tool",
        tool_call_id: "call_0_1",
        content: expectedCap(mid, 378),
      },
    ]);
  });

  it("removes at least the requested excess when it is attainable", () => {
    const big = textOfTokens(1_128, 1, "B");
    const mid = textOfTokens(628, 1, "M");
    const rounds = [makeToolRound(0, [big, mid])];

    const out = truncateKeptRoundResults(rounds, 750, 1);

    const before = 1_128 + 628;
    const after = out.messages
      .slice(1)
      .reduce(
        (sum, m) => sum + estimateTextTokens(contentText(m.content), 1),
        0,
      );
    expect(before - after).toBeGreaterThanOrEqual(750);
  });

  it(`floors every result at ${String(MIN_TRUNCATED_TOOL_TOKENS)} tokens when the excess exceeds the reducible total`, () => {
    const a = textOfTokens(600, 1, "A");
    const b = textOfTokens(900, 1, "C");
    const rounds = [makeToolRound(0, [a]), makeToolRound(1, [b])];

    const out = truncateKeptRoundResults(rounds, 1_000_000, 1);

    expect(out.truncatedCount).toBe(2);
    expect(out.messages).toStrictEqual([
      rounds[0]?.assistantMessage,
      { role: "tool", tool_call_id: "call_0_0", content: expectedCap(a, 128) },
      rounds[1]?.assistantMessage,
      { role: "tool", tool_call_id: "call_1_0", content: expectedCap(b, 128) },
    ]);
  });

  it("labels the truncation marker with each result's tool name", () => {
    const rounds = [
      makeToolRound(0, [textOfTokens(2_000)], { name: "read_file" }),
    ];
    const out = truncateKeptRoundResults(rounds, 1_000, 1);
    expect(out.messages[1]).toMatchObject({
      content: expect.stringContaining("[... read_file truncated ~") as unknown,
    });
  });

  it("skips small results while shrinking large ones in the same round", () => {
    const big = textOfTokens(1_128, 1, "B");
    const rounds = [makeToolRound(0, ["tiny", big])];

    const out = truncateKeptRoundResults(rounds, 500, 1);

    expect(out.truncatedCount).toBe(1);
    expect(out.messages[1]).toBe(rounds[0]?.toolMessages[0]?.message);
    expect(out.messages[2]).toStrictEqual({
      role: "tool",
      tool_call_id: "call_0_1",
      content: expectedCap(big, 628),
    });
  });

  it("does not truncate a result by a fraction of a token", () => {
    // Reducible 1 token, ratio 0.4 -> target floor(129 - 0.4) = 128 < 129: truncated.
    const rounds = [makeToolRound(0, [textOfTokens(129)])];
    const shrunk = truncateKeptRoundResults(rounds, 0.4, 1);
    expect(shrunk.truncatedCount).toBe(1);

    // Ratio 0 keeps target at 129 >= 129: skipped.
    const kept = truncateKeptRoundResults(rounds, 0, 1);
    expect(kept.truncatedCount).toBe(0);
  });

  it("does not mutate the input rounds", () => {
    const rounds = [makeToolRound(0, [textOfTokens(2_000)])];
    const snapshot = structuredClone(rounds);
    truncateKeptRoundResults(rounds, 1_000, 1);
    expect(rounds).toStrictEqual(snapshot);
  });
});

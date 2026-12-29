import { describe, expect, it } from "vitest";
import type { HistoryMessage } from "../../types/Compaction";
import { historyToMessages } from "../compactChat";

describe("historyToMessages — includeReasoning", () => {
  it("replays stored trace.reasoning as reasoning_content only when includeReasoning is true", () => {
    const plainWithReasoning: HistoryMessage = {
      id: 5,
      role: "assistant",
      message: "final plain reply",
      trace: {
        reasoning: [
          { round: 0, text: "First thought" },
          { round: 1, text: "Second thought" },
        ],
        steps: [],
      },
    };
    const toolWithReasoning: HistoryMessage = {
      id: 6,
      role: "assistant",
      message: "done with tool",
      trace: {
        reasoning: [{ round: 0, text: "Decided to call search" }],
        steps: [
          {
            id: "c1",
            name: "search",
            args: { q: "x" },
            result: "ok",
            ok: true,
            durationMs: 12,
            callIndex: 1,
            callTotal: 1,
            previewHidden: false,
          },
        ],
      },
    };
    const whitespaceReasoning: HistoryMessage = {
      id: 7,
      role: "assistant",
      message: "blank thought",
      trace: {
        reasoning: [{ round: 0, text: "   \n  " }],
        steps: [],
      },
    };

    // Default (includeReasoning omitted): no reasoning_content on either.
    expect(
      "reasoning_content" in
        (historyToMessages(plainWithReasoning)[0] as unknown as Record<
          string,
          unknown
        >),
    ).toBe(false);
    expect(
      "reasoning_content" in
        (historyToMessages(toolWithReasoning)[0] as unknown as Record<
          string,
          unknown
        >),
    ).toBe(false);

    // includeReasoning: true attaches joined reasoning_content and skips whitespace-only traces.
    expect(
      historyToMessages(plainWithReasoning, { includeReasoning: true }),
    ).toStrictEqual([
      {
        role: "assistant",
        content: "final plain reply",
        reasoning_content: "First thought\n\nSecond thought",
      },
    ]);
    expect(
      historyToMessages(whitespaceReasoning, { includeReasoning: true }),
    ).toStrictEqual([{ role: "assistant", content: "blank thought" }]);

    const toolReplayed = historyToMessages(toolWithReasoning, {
      includeReasoning: true,
    });
    expect(toolReplayed[0]).toStrictEqual({
      role: "assistant",
      content: null,
      reasoning_content: "Decided to call search",
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "search", arguments: '{"q":"x"}' },
        },
      ],
    });
  });
});

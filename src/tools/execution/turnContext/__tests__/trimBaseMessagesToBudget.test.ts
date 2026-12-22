import type { ChatCompletionMessageParam } from "openai/resources";
import { describe, expect, it } from "vitest";
import { estimateMessagesTokens } from "~/utils/messageTokens";
import { textOfTokens } from "~~/test/test-utils/tools";
import { trimBaseMessagesToBudget } from "../trimBaseMessagesToBudget";

const tokens = (messages: readonly ChatCompletionMessageParam[]) =>
  estimateMessagesTokens(messages, undefined, 1);

describe("trimBaseMessagesToBudget — dropping history", () => {
  it("returns an equal copy when already within budget", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "system", content: "s" },
      { role: "user", content: "q" },
    ];
    const out = trimBaseMessagesToBudget(base, tokens(base), 1);
    expect(out).toStrictEqual({ messages: base, dropped: 0, truncated: false });
    expect(out.messages).not.toBe(base);
  });

  it("drops the oldest non-system messages until the rest fits", () => {
    const system: ChatCompletionMessageParam = { role: "system", content: "s" };
    const current: ChatCompletionMessageParam = { role: "user", content: "q" };
    const base: ChatCompletionMessageParam[] = [
      system,
      { role: "user", content: textOfTokens(100) },
      { role: "assistant", content: textOfTokens(100) },
      { role: "user", content: textOfTokens(20) },
      current,
    ];
    // Keeping [system, user(20), current] costs 5 + 24 + 5 = 34.
    const out = trimBaseMessagesToBudget(base, 34, 1);
    expect(out).toStrictEqual({
      messages: [system, base[3], current],
      dropped: 2,
      truncated: false,
    });
  });

  it("drops one more message when the budget is a single token tighter", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "system", content: "s" },
      { role: "user", content: textOfTokens(100) },
      { role: "user", content: textOfTokens(20) },
      { role: "user", content: "q" },
    ];
    const out = trimBaseMessagesToBudget(base, 33, 1);
    expect(out.dropped).toBe(2);
    expect(out.messages).toStrictEqual([base[0], base[3]]);
  });

  it("keeps every leading system message", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "system", content: textOfTokens(50) },
      { role: "system", content: textOfTokens(50) },
      { role: "user", content: textOfTokens(50) },
      { role: "user", content: "q" },
    ];
    const out = trimBaseMessagesToBudget(base, 1, 1);
    expect(out.messages.slice(0, 2)).toStrictEqual(base.slice(0, 2));
    expect(out.dropped).toBe(1);
  });

  it("drops an assistant tool-call message together with its tool results", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "system", content: "s" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "search", arguments: textOfTokens(100) },
          },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "r1" },
      { role: "tool", tool_call_id: "c2", content: "r2" },
      { role: "user", content: "q" },
    ];
    const out = trimBaseMessagesToBudget(base, 10, 1);
    expect(out).toStrictEqual({
      messages: [base[0], base[4]],
      dropped: 3,
      truncated: false,
    });
  });

  it("never removes the final message, even a trailing tool result", () => {
    const base: ChatCompletionMessageParam[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "search", arguments: textOfTokens(100) },
          },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "r1" },
    ];
    const out = trimBaseMessagesToBudget(base, 1, 1);
    expect(out).toStrictEqual({
      messages: [base[1]],
      dropped: 1,
      truncated: false,
    });
  });

  it("does not drop anything when only system messages exist", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "system", content: textOfTokens(500) },
    ];
    const out = trimBaseMessagesToBudget(base, 10, 1);
    expect(out).toStrictEqual({ messages: base, dropped: 0, truncated: false });
  });

  it("handles an empty list", () => {
    expect(trimBaseMessagesToBudget([], 0, 1)).toStrictEqual({
      messages: [],
      dropped: 0,
      truncated: false,
    });
  });

  it("does not mutate the input array", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "user", content: textOfTokens(500) },
      { role: "user", content: "q" },
    ];
    const snapshot = structuredClone(base);
    trimBaseMessagesToBudget(base, 5, 1);
    expect(base).toStrictEqual(snapshot);
  });
});

describe("trimBaseMessagesToBudget — truncating the current user message", () => {
  it("truncates a giant final user string to fit the budget", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "system", content: "s" },
      { role: "user", content: textOfTokens(1_000, 1, "q") },
    ];
    const out = trimBaseMessagesToBudget(base, 300, 1);

    expect(out.dropped).toBe(0);
    expect(out.truncated).toBe(true);
    expect(out.messages[0]).toBe(base[0]);
    expect(out.messages[1]).toMatchObject({
      role: "user",
      content: expect.stringContaining(
        "[... user prompt truncated ~",
      ) as unknown,
    });
    expect(tokens(out.messages)).toBeLessThanOrEqual(300);
  });

  it("keeps at least 64 tokens of the user prompt", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "user", content: textOfTokens(1_000, 1, "q") },
    ];
    const out = trimBaseMessagesToBudget(base, 10, 1);
    expect(out).toStrictEqual({
      messages: [{ role: "user", content: "q".repeat(64) }],
      dropped: 0,
      truncated: true,
    });
  });

  it("drops history first and only then truncates the current message", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "user", content: textOfTokens(500) },
      { role: "user", content: textOfTokens(1_000, 1, "q") },
    ];
    const out = trimBaseMessagesToBudget(base, 300, 1);
    expect(out.dropped).toBe(1);
    expect(out.truncated).toBe(true);
    expect(out.messages).toHaveLength(1);
    expect(tokens(out.messages)).toBeLessThanOrEqual(300);
  });

  it("sheds text from array parts, leaving images and small parts intact", () => {
    const image = {
      type: "image_url" as const,
      image_url: { url: "https://x/y.png" },
    };
    const small = { type: "text" as const, text: textOfTokens(64, 1, "s") };
    const big = { type: "text" as const, text: textOfTokens(2_000, 1, "b") };
    const base: ChatCompletionMessageParam[] = [
      { role: "user", content: [small, image, big] },
    ];

    const out = trimBaseMessagesToBudget(base, 700, 1);

    expect(out.truncated).toBe(true);
    const parts = (out.messages[0] as { content: unknown[] }).content;
    expect(parts[0]).toStrictEqual(small);
    expect(parts[1]).toStrictEqual(image);
    expect(parts[2]).toMatchObject({
      type: "text",
      text: expect.stringContaining("[... attachment truncated ~") as unknown,
    });
    expect(tokens(out.messages)).toBeLessThanOrEqual(700);
  });

  it("stops shedding array parts once the excess is covered", () => {
    const first = { type: "text" as const, text: textOfTokens(1_000, 1, "f") };
    const second = { type: "text" as const, text: textOfTokens(1_000, 1, "g") };
    const base: ChatCompletionMessageParam[] = [
      { role: "user", content: [first, second] },
    ];
    // Total = 1000 + 1 (join newline) + 1000 + 4 = 2005; excess 505 < 936 shed from part 1.
    const out = trimBaseMessagesToBudget(base, 1_500, 1);
    const parts = (out.messages[0] as { content: unknown[] }).content;
    expect(parts[1]).toStrictEqual(second);
    expect(tokens(out.messages)).toBeLessThanOrEqual(1_500);
  });

  it("leaves a final assistant message alone even when still over budget", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "assistant", content: textOfTokens(1_000) },
    ];
    const out = trimBaseMessagesToBudget(base, 10, 1);
    expect(out).toStrictEqual({ messages: base, dropped: 0, truncated: false });
  });
});

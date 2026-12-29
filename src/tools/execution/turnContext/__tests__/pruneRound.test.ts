import { describe, expect, it } from "vitest";
import { makeToolRound, textOfTokens } from "~~/test/test-utils/tools";
import { pruneRound } from "../pruneRound";
import { PRUNE_MIN_TOKENS } from "../utils";

describe("pruneRound", () => {
  it("keeps the assistant message as the first entry by reference", () => {
    const record = makeToolRound(0, ["ok"]);
    const out = pruneRound(record, 1);
    expect(out[0]).toBe(record.assistantMessage);
  });

  it(`keeps results of exactly ${String(PRUNE_MIN_TOKENS)} tokens verbatim`, () => {
    expect(PRUNE_MIN_TOKENS).toBe(64);
    const record = makeToolRound(0, [textOfTokens(64)]);
    const out = pruneRound(record, 1);
    expect(out).toHaveLength(2);
    expect(out[1]).toBe(record.toolMessages[0]?.message);
  });

  it("replaces a result above the threshold with an exact tombstone", () => {
    const record = makeToolRound(2, [textOfTokens(65)], { name: "fetch_page" });
    const out = pruneRound(record, 1);
    expect(out[1]).toStrictEqual({
      role: "tool",
      tool_call_id: "call_2_0",
      content:
        '[Mid-turn context guard: output of "fetch_page" from round 3 (~65 tokens) omitted to stay within the context budget. Re-run the tool if you need exact details.]',
    });
  });

  it("estimates the omitted size with the caller's chars-per-token ratio", () => {
    // 360 chars at 3.6 chars/token = 100 tokens.
    const record = makeToolRound(0, ["y".repeat(360)]);
    const out = pruneRound(record, 3.6);
    expect(out[1]).toMatchObject({
      content: expect.stringContaining("(~100 tokens)") as unknown,
    });

    // The same text at 10 chars/token is 36 tokens, under the threshold.
    const kept = pruneRound(record, 10);
    expect(kept[1]).toBe(record.toolMessages[0]?.message);
  });

  it("prunes each result independently and preserves call ids and order", () => {
    const record = makeToolRound(1, ["small", textOfTokens(500), "tiny"]);
    const out = pruneRound(record, 1);

    expect(out).toHaveLength(4);
    expect(out[1]).toBe(record.toolMessages[0]?.message);
    expect(out[2]).toStrictEqual({
      role: "tool",
      tool_call_id: "call_1_1",
      content:
        '[Mid-turn context guard: output of "search" from round 2 (~500 tokens) omitted to stay within the context budget. Re-run the tool if you need exact details.]',
    });
    expect(out[3]).toBe(record.toolMessages[2]?.message);
  });

  it("measures array content through its text parts", () => {
    const record = makeToolRound(0, ["placeholder"]);
    const arrayRecord = {
      ...record,
      toolMessages: [
        {
          toolName: "search",
          message: {
            role: "tool" as const,
            tool_call_id: "call_0_0",
            content: [
              { type: "text" as const, text: textOfTokens(40) },
              { type: "text" as const, text: textOfTokens(40) },
            ],
          },
        },
      ],
    };
    // 40 + "\n" + 40 = 81 chars -> 81 tokens.
    const out = pruneRound(arrayRecord, 1);
    expect(out[1]).toMatchObject({
      content: expect.stringContaining("(~81 tokens)") as unknown,
    });
  });

  it("does not mutate the input record", () => {
    const record = makeToolRound(0, [textOfTokens(200)]);
    const snapshot = structuredClone(record);
    pruneRound(record, 1);
    expect(record).toStrictEqual(snapshot);
  });

  it("strips reasoning_content from pruned assistant messages without mutating the record", () => {
    const base = makeToolRound(0, [textOfTokens(200)]);
    const record = {
      ...base,
      assistantMessage: {
        ...base.assistantMessage,
        reasoning_content: "long chain of thought to reclaim",
      } as typeof base.assistantMessage,
    };

    const out = pruneRound(record, 1);
    expect(
      "reasoning_content" in (out[0] as unknown as Record<string, unknown>),
    ).toBe(false);
    expect(out[0]).toStrictEqual(base.assistantMessage);
    expect(
      (record.assistantMessage as unknown as { reasoning_content?: string })
        .reasoning_content,
    ).toBe("long chain of thought to reclaim");
  });
});

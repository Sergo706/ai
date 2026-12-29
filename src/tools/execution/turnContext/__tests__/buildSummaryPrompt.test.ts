import { describe, expect, it } from "vitest";
import { truncateTextByTokens } from "~/utils/truncateTextByTokens";
import { makeToolRound, textOfTokens } from "~~/test/test-utils/tools";
import { buildSummaryPrompt } from "../buildSummaryPrompt";

const INSTRUCTIONS = `Merge the existing working summary (if any) with the new tool-execution rounds below into one concise, factual working summary for continuing the current task.
- Preserve the current goal, active plan, and exact remaining steps to complete the task
- Preserve exact file paths created, modified, or inspected, plus key exported symbol names, types, and function signatures
- Preserve concrete facts, IDs, durations/figures, URLs, and verified findings
- Preserve failed tool attempts and constraints so they are not repeated
- Do not invent anything not present in the tool outputs

New tool rounds:
`;

describe("buildSummaryPrompt — structure", () => {
  it("renders the instructions and every round with 1-based labels", () => {
    const prompt = buildSummaryPrompt(
      null,
      [
        makeToolRound(0, ["found 3"], { content: "looking up" }),
        makeToolRound(1, ["page body"], { name: "fetch", args: '{"u":"a"}' }),
      ],
      10_000,
      1,
    );

    expect(prompt).toBe(
      `${INSTRUCTIONS}--- Round 1 ---
assistant: looking up
tool_call: search({"q":"x"})
tool_result[search]: found 3
--- Round 2 ---
tool_call: fetch({"u":"a"})
tool_result[fetch]: page body`,
    );
  });

  it("prefixes the existing summary when one is carried", () => {
    const prompt = buildSummaryPrompt(
      "earlier facts",
      [makeToolRound(3, ["r"])],
      10_000,
      1,
    );
    expect(prompt).toBe(
      `Existing mid-turn working summary:
earlier facts

${INSTRUCTIONS}--- Round 4 ---
tool_call: search({"q":"x"})
tool_result[search]: r`,
    );
  });

  it("treats an empty previous summary as absent", () => {
    const prompt = buildSummaryPrompt("", [], 10_000, 1);
    expect(prompt).toBe(INSTRUCTIONS);
  });

  it("omits whitespace-only assistant text and trims the rest", () => {
    const blank = buildSummaryPrompt(
      null,
      [makeToolRound(0, ["r"], { content: "   \n " })],
      10_000,
      1,
    );
    expect(blank).not.toContain("assistant:");

    const padded = buildSummaryPrompt(
      null,
      [makeToolRound(0, ["r"], { content: "  plan  " })],
      10_000,
      1,
    );
    expect(padded).toContain("\nassistant: plan\n");
  });

  it("reads array content from text parts of assistant and tool messages", () => {
    const record = makeToolRound(0, ["placeholder"]);
    const prompt = buildSummaryPrompt(
      null,
      [
        {
          round: 0,
          assistantMessage: {
            ...record.assistantMessage,
            content: [{ type: "text", text: "part-a" }],
          },
          toolMessages: [
            {
              toolName: "search",
              message: {
                role: "tool",
                tool_call_id: "call_0_0",
                content: [
                  { type: "text", text: "x1" },
                  { type: "text", text: "x2" },
                ],
              },
            },
          ],
        },
      ],
      10_000,
      1,
    );
    expect(prompt).toContain("assistant: part-a\n");
    expect(prompt.endsWith("tool_result[search]: x1\nx2")).toBe(true);
  });

  it("skips tool calls that are not function calls", () => {
    const record = makeToolRound(0, ["r"]);
    const prompt = buildSummaryPrompt(
      null,
      [
        {
          ...record,
          assistantMessage: {
            ...record.assistantMessage,
            tool_calls: [
              {
                id: "custom_1",
                type: "custom",
                custom: { name: "grep", input: "x" },
              },
              ...(record.assistantMessage.tool_calls ?? []),
            ],
          },
        },
      ],
      10_000,
      1,
    );
    expect(prompt).not.toContain("grep");
    expect(prompt).toContain('tool_call: search({"q":"x"})');
  });

  it("handles an assistant message without tool_calls", () => {
    const record = makeToolRound(0, []);
    const { tool_calls: _ignored, ...assistantMessage } =
      record.assistantMessage;
    const prompt = buildSummaryPrompt(
      null,
      [{ round: 0, assistantMessage, toolMessages: [] }],
      10_000,
      1,
    );
    expect(prompt).toBe(`${INSTRUCTIONS}--- Round 1 ---`);
  });
});

describe("buildSummaryPrompt — budgets", () => {
  it("splits the excerpt budget across rounds and parts", () => {
    // 1 round, parts = 1 (assistant slot) + 1 call + 1 result = 3.
    // perRound = 900, partBudget = 300.
    const body = textOfTokens(1_000, 1, "b");
    const prompt = buildSummaryPrompt(null, [makeToolRound(0, [body])], 900, 1);
    const expected = truncateTextByTokens(body, 300, {
      charsPerToken: 1,
      label: "search",
    }).text;
    expect(prompt.endsWith(`tool_result[search]: ${expected}`)).toBe(true);
    expect(expected).toContain("[... search truncated ~");
  });

  it("divides the budget per round before per part", () => {
    // 2 rounds -> perRound 600; each round has 3 parts -> 200 per part.
    const body = textOfTokens(1_000, 1, "c");
    const prompt = buildSummaryPrompt(
      null,
      [makeToolRound(0, [body]), makeToolRound(1, [body])],
      1_200,
      1,
    );
    const expected = truncateTextByTokens(body, 200, {
      charsPerToken: 1,
      label: "search",
    }).text;
    expect(prompt.split(`tool_result[search]: ${expected}`)).toHaveLength(3);
  });

  it("floors the per-round budget at 128 and the per-part budget at 64", () => {
    // max 10 -> perRound 128; 3 parts -> floor(42) raised to 64.
    const body = textOfTokens(500, 1, "d");
    const prompt = buildSummaryPrompt(null, [makeToolRound(0, [body])], 10, 1);
    const expected = truncateTextByTokens(body, 64, {
      charsPerToken: 1,
      label: "search",
    }).text;
    expect(prompt.endsWith(`tool_result[search]: ${expected}`)).toBe(true);
    expect(expected).toBe("d".repeat(64));
  });

  it("truncates assistant text and call arguments with their own labels", () => {
    const longText = textOfTokens(1_000, 1, "t");
    const longArgs = textOfTokens(1_000, 1, "a");
    const prompt = buildSummaryPrompt(
      null,
      [
        makeToolRound(0, ["r"], {
          content: longText,
          args: longArgs,
          name: "lookup",
        }),
      ],
      900,
      1,
    );
    const assistant = truncateTextByTokens(longText, 300, {
      charsPerToken: 1,
      label: "assistant",
    }).text;
    const args = truncateTextByTokens(longArgs, 300, {
      charsPerToken: 1,
      label: "lookup",
    }).text;
    expect(prompt).toContain(`assistant: ${assistant}\n`);
    expect(prompt).toContain(`tool_call: lookup(${args})\n`);
    expect(assistant).toContain("[... assistant truncated ~");
    expect(args).toContain("[... lookup truncated ~");
  });

  it("uses the caller's chars-per-token ratio when truncating", () => {
    const body = "e".repeat(3_600); // 1_000 tokens at 3.6
    const prompt = buildSummaryPrompt(
      null,
      [makeToolRound(0, [body])],
      900,
      3.6,
    );
    const expected = truncateTextByTokens(body, 300, {
      charsPerToken: 3.6,
      label: "search",
    }).text;
    expect(prompt.endsWith(`tool_result[search]: ${expected}`)).toBe(true);
  });

  it("treats zero rounds as one when dividing the budget", () => {
    expect(buildSummaryPrompt(null, [], 0, 1)).toBe(INSTRUCTIONS);
  });
});

import type { ChatCompletionMessageParam } from "openai/resources";
import { describe, expect, it, vi } from "vitest";
import {
  estimateMessagesTokens,
  estimateToolDefinitionsTokens,
} from "~/utils/messageTokens";
import { truncateTextByTokens } from "~/utils/truncateTextByTokens";
import {
  delta,
  routedFake,
  toolCallDelta,
  usageFrame,
} from "~~/test/test-utils/streamLlm";
import {
  makeBaseMessages,
  makeLoopContext,
  textOfTokens,
  toolPairingViolations,
} from "~~/test/test-utils/tools";
import type { ToolLoopOptions } from "~~/src/types/ToolExecutionTypes.js";
import { runToolRounds } from "../runRounds.js";

const searchTool = {
  type: "function" as const,
  function: {
    name: "search",
    description: "Search things",
    parameters: { type: "object", properties: {} },
  },
};

function messagesOf(
  body: Record<string, unknown>,
): ChatCompletionMessageParam[] {
  return (body as { messages: ChatCompletionMessageParam[] }).messages;
}

function options(
  client: unknown,
  overrides: Partial<ToolLoopOptions> = {},
): ToolLoopOptions {
  return {
    client: client as never,
    model: "deepseek-chat",
    messages: makeBaseMessages(),
    availableTools: [searchTool] as never,
    tools: {
      temperature: 0.2,
      maxRounds: 5,
      maxCalls: 20,
    } as never,
    chat: { temperature: 0.4, maxTokens: 500 },
    stream: true,
    ...overrides,
  };
}

describe("runToolRounds — tools.context integration", () => {
  it("compacts older rounds across rounds and leaves options.messages untouched", async () => {
    const fake = routedFake({
      streams: [
        [toolCallDelta(0, "call_a", "search", '{"q":"x"}', "tool_calls")],
        [toolCallDelta(0, "call_b", "search", '{"q":"y"}', "tool_calls")],
        [delta("done", "stop")],
      ],
    });
    const firstResult = textOfTokens(2_000, 1, "a");
    const secondResult = textOfTokens(2_000, 1, "b");
    const handler = vi
      .fn()
      .mockReturnValueOnce(firstResult)
      .mockReturnValueOnce(secondResult);
    const original = makeBaseMessages();
    const snapshot = structuredClone(original);

    const result = await runToolRounds(
      options(fake.client, {
        messages: original,
        handlers: { search: handler },
        tools: {
          temperature: 0.2,
          maxRounds: 5,
          maxCalls: 20,
          context: makeLoopContext({
            contextWindow: 3_000,
            keepRecentRounds: 1,
          }),
        } as never,
      }),
    );

    expect(result).toStrictEqual({ answerStreamed: true });
    expect(original).toStrictEqual(snapshot);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(fake.streamed).toHaveLength(3);

    // Request 0 has no completed rounds yet.
    expect(messagesOf(fake.streamed[0])).toHaveLength(2);

    // Request 1 sees round 0 verbatim.
    const firstReplay = messagesOf(fake.streamed[1]);
    expect(firstReplay).toHaveLength(4);
    expect(firstReplay[3]).toStrictEqual({
      role: "tool",
      tool_call_id: "call_a",
      content: firstResult,
    });

    // Request 2 prunes round 0 and keeps round 1 verbatim.
    const secondReplay = messagesOf(fake.streamed[2]);
    expect(secondReplay).toHaveLength(6);
    expect(secondReplay[3]).toMatchObject({
      role: "tool",
      tool_call_id: "call_a",
      content: expect.stringContaining(
        '[Mid-turn context guard: output of "search" from round 1',
      ) as unknown,
    });
    expect(secondReplay[5]).toStrictEqual({
      role: "tool",
      tool_call_id: "call_b",
      content: secondResult,
    });
    expect(toolPairingViolations(secondReplay)).toEqual([]);

    for (const body of fake.streamed) {
      expect(body.stream_options).toStrictEqual({ include_usage: true });
    }
  });

  it("calibrates from provider usage so a prompt that fits raw is compacted", async () => {
    const fake = routedFake({
      streams: [
        [
          toolCallDelta(0, "call_a", "search", '{"q":"x"}', "tool_calls"),
          usageFrame(2_000),
        ],
        [delta("done", "stop")],
      ],
    });
    const toolResult = textOfTokens(500, 1, "z");
    const handler = vi.fn(() => toolResult);
    const rawRoundOne =
      estimateToolDefinitionsTokens([searchTool], 1) +
      estimateMessagesTokens(
        [
          ...makeBaseMessages(),
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_a",
                type: "function",
                function: { name: "search", arguments: '{"q":"x"}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_a", content: toolResult },
        ],
        undefined,
        1,
      );

    // Raw estimate fits, but the 2.5x calibration pushes it over.
    expect(rawRoundOne).toBeLessThanOrEqual(1_000);
    expect(Math.ceil(rawRoundOne * 2.5)).toBeGreaterThan(1_000);

    const result = await runToolRounds(
      options(fake.client, {
        handlers: { search: handler },
        tools: {
          temperature: 0.2,
          maxRounds: 5,
          maxCalls: 20,
          context: makeLoopContext({
            contextWindow: 1_000,
            keepRecentRounds: 0,
          }),
        } as never,
      }),
    );

    expect(result).toStrictEqual({ answerStreamed: true });
    expect(fake.streamed).toHaveLength(2);
    const secondReq = messagesOf(fake.streamed[1]);
    expect(secondReq[3]).toMatchObject({
      role: "tool",
      tool_call_id: "call_a",
      content: expect.stringContaining("Mid-turn context guard") as unknown,
    });
    expect(secondReq[3]).not.toStrictEqual({
      role: "tool",
      tool_call_id: "call_a",
      content: toolResult,
    });
  });

  it("compacts the final request and keeps the trailing final-answer instruction", async () => {
    const fake = routedFake({
      streams: [
        [toolCallDelta(0, "call_a", "search", '{"q":"x"}', "tool_calls")],
      ],
    });
    const handler = vi.fn(() => textOfTokens(2_000, 1, "r"));

    const result = await runToolRounds(
      options(fake.client, {
        handlers: { search: handler },
        tools: {
          temperature: 0.2,
          maxRounds: 1,
          maxCalls: 20,
          context: makeLoopContext({
            contextWindow: 1_200,
            keepRecentRounds: 0,
          }),
        } as never,
      }),
    );

    const finalMessages = result.finalRequest?.messages ?? [];
    expect(finalMessages.at(-1)).toMatchObject({
      role: "system",
      content: expect.stringContaining("final user-facing answer") as unknown,
    });
    const toolMessage = finalMessages.find(
      (message) => message.role === "tool",
    );
    expect(toolMessage).toMatchObject({
      content: expect.stringContaining("Mid-turn context guard") as unknown,
    });
    expect(toolPairingViolations(finalMessages)).toEqual([]);
  });

  it("applies toolMaxResultTokens to the model and the trace result", async () => {
    const fake = routedFake({
      streams: [
        [toolCallDelta(0, "call_a", "search", '{"q":"x"}', "tool_calls")],
        [delta("done", "stop")],
      ],
    });
    const raw = textOfTokens(1_000, 1, "x");
    const expected = truncateTextByTokens(raw, 300, {
      charsPerToken: 1,
      label: "search",
    }).text;
    const onToolResult = vi.fn();

    const result = await runToolRounds(
      options(fake.client, {
        handlers: { search: () => raw },
        onToolResult,
        toolMaxResultTokens: { search: 300 },
        tools: {
          temperature: 0.2,
          maxRounds: 5,
          maxCalls: 20,
          context: makeLoopContext({ contextWindow: 10_000 }),
        } as never,
      }),
    );

    expect(result).toStrictEqual({ answerStreamed: true });
    const secondReq = messagesOf(fake.streamed[1]);
    expect(secondReq[3]).toStrictEqual({
      role: "tool",
      tool_call_id: "call_a",
      content: expected,
    });
    expect(onToolResult).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "call_a",
        result: expected,
      }),
    );
  });

  it("echoes reasoning_content intra-turn only when preserveReasoning is enabled and strips it when pruned", async () => {
    const buildFake = () =>
      routedFake({
        streams: [
          [
            delta("", null, { reasoning_content: "Plan step 1: search." }),
            toolCallDelta(0, "c1", "search", '{"q":"a"}', "tool_calls"),
          ],
          [
            delta("", null, { reasoning_content: "Plan step 2: refine." }),
            toolCallDelta(0, "c2", "search", '{"q":"b"}', "tool_calls"),
          ],
          [delta("final answer", "stop")],
        ],
      });

    // Default (preserveReasoning omitted / false): reasoning_content is not echoed.
    const fakeOff = buildFake();
    await runToolRounds(
      options(fakeOff.client, {
        handlers: { search: () => "ok" },
      }),
    );
    const offRound1Assistant = messagesOf(
      fakeOff.streamed[1],
    )[2] as unknown as Record<string, unknown>;
    expect("reasoning_content" in offRound1Assistant).toBe(false);

    // preserveReasoning: "turn": echoed on intra-turn assistant messages, then stripped when pruned.
    const fakeOn = buildFake();
    const bigResult = textOfTokens(2_000, 1, "r");
    let calls = 0;
    await runToolRounds(
      options(fakeOn.client, {
        handlers: {
          search: () => {
            calls += 1;
            return calls === 1 ? bigResult : "small";
          },
        },
        tools: {
          temperature: 0.2,
          maxRounds: 5,
          maxCalls: 20,
          preserveReasoning: "turn",
          context: makeLoopContext({
            contextWindow: 1_500,
            keepRecentRounds: 1,
          }),
        } as never,
      }),
    );

    const onRound1Assistant = messagesOf(
      fakeOn.streamed[1],
    )[2] as unknown as Record<string, unknown>;
    expect(onRound1Assistant.reasoning_content).toBe("Plan step 1: search.");

    // Round 2 pruned round 0 (stripping its reasoning_content) while keeping round 1's reasoning_content.
    const onRound2 = messagesOf(fakeOn.streamed[2]);
    const prunedAssistant = onRound2[2] as unknown as Record<string, unknown>;
    const keptAssistant = onRound2[4] as unknown as Record<string, unknown>;
    expect("reasoning_content" in prunedAssistant).toBe(false);
    expect(keptAssistant.reasoning_content).toBe("Plan step 2: refine.");
  });

  it("reports fallbackReason when summarizer returns empty content and uses hysteresis on subsequent rounds", async () => {
    const emptyReasoningCompletion = {
      id: "chatcmpl-empty",
      object: "chat.completion",
      created: 0,
      model: "test-model",
      choices: [
        {
          index: 0,
          finish_reason: "length",
          logprobs: null,
          message: {
            role: "assistant",
            content: "",
            reasoning_content: "ran out of tokens thinking",
            refusal: null,
          },
        },
      ],
    };
    const validSummaryCompletion = {
      id: "chatcmpl-ok",
      object: "chat.completion",
      created: 0,
      model: "test-model",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          logprobs: null,
          message: {
            role: "assistant",
            content: "Summary: completed initial heavy scan.",
            refusal: null,
          },
        },
      ],
    };

    const fake = routedFake({
      streams: [
        [toolCallDelta(0, "c0", "search", '{"q":"0"}', "tool_calls")],
        [toolCallDelta(0, "c1", "search", '{"q":"1"}', "tool_calls")],
        [toolCallDelta(0, "c2", "search", '{"q":"2"}', "tool_calls")],
        [toolCallDelta(0, "c3", "search", '{"q":"3"}', "tool_calls")],
        [delta("all done", "stop")],
      ],
      completions: [emptyReasoningCompletion, validSummaryCompletion],
    });

    const onCompact = vi.fn();
    let idx = 0;
    await runToolRounds(
      options(fake.client, {
        handlers: {
          search: () => {
            idx += 1;
            // Rounds 0 and 1 are big (push over 3,000 budget); rounds 2 and 3 are tiny.
            return idx <= 2 ? textOfTokens(1_800, 1, "b") : "tiny";
          },
        },
        tools: {
          temperature: 0.2,
          maxRounds: 8,
          maxCalls: 20,
          context: makeLoopContext({
            contextWindow: 3_000,
            keepRecentRounds: 1,
            summarize: true,
            onCompact,
          }),
        } as never,
      }),
    );

    // Round 2 hit empty summary -> fallbackReason: "empty_summary".
    // Round 3 succeeded summarizing -> summaryState established.
    // Round 4 stayed under 3,000 budget via hysteresis -> NO summarizer call, NO onCompact call!
    expect(fake.completed).toHaveLength(2);
    expect(onCompact).toHaveBeenCalledTimes(2);
    expect(onCompact.mock.calls[0]?.[0]).toMatchObject({
      round: 2,
      strategy: "prune",
      fallbackReason: "empty_summary",
    });
    expect(onCompact.mock.calls[1]?.[0]).toMatchObject({
      round: 3,
      strategy: "summarize",
    });
    expect(
      "fallbackReason" in
        (onCompact.mock.calls[1]?.[0] as Record<string, unknown>),
    ).toBe(false);
  });
});

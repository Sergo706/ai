import type { ChatCompletionTool } from "openai/resources";
import { describe, expect, it } from "vitest";
import {
  delta,
  finishOnly,
  routedFake,
  toolCallDelta,
  usageFrame,
} from "../../../../test/test-utils/streamLlm";
import type {
  RoundToolsSnapshot,
  ToolLoopClient,
} from "../../../types/ToolExecutionTypes";
import { executeToolLoop } from "../executeToolLoop";
import { prepareTurnMessages, type ToolRoundRecord } from "../turnContext";

function fnTool(name: string): ChatCompletionTool {
  return {
    type: "function",
    function: {
      name,
      description: `Tool ${name}`,
      parameters: { type: "object", properties: {} },
    },
  };
}

describe("dynamic per-round tools & compaction", () => {
  it("resolves updated availableTools and handlers across rounds via resolveRoundTools", async () => {
    let unlocked = false;

    const resolveRoundTools = (): RoundToolsSnapshot => {
      if (!unlocked) {
        return {
          availableTools: [fnTool("unlock_feature")],
          handlers: {
            unlock_feature: () => {
              unlocked = true;
              return "unlocked";
            },
          },
        };
      }
      return {
        availableTools: [fnTool("unlock_feature"), fnTool("secret_action")],
        handlers: {
          unlock_feature: () => "already unlocked",
          secret_action: () => JSON.stringify({ secret: 42 }),
        },
      };
    };

    const fake = routedFake({
      streams: [
        [
          toolCallDelta(0, "c1", "unlock_feature", "{}", "tool_calls"),
          usageFrame(100, 10),
        ],
        [
          toolCallDelta(0, "c2", "secret_action", "{}", "tool_calls"),
          usageFrame(140, 10),
        ],
        [delta("Final answer: 42", "stop"), finishOnly("stop")],
      ],
    });

    const completion = await executeToolLoop({
      client: fake.client as unknown as ToolLoopClient,
      model: "test-model",
      messages: [{ role: "user", content: "Run secret action" }],
      availableTools: resolveRoundTools().availableTools,
      resolveRoundTools,
      handlers: resolveRoundTools().handlers,
      tools: { temperature: 0.1, maxTokens: 512, maxRounds: 5, maxCalls: 10 },
      chat: { temperature: 0.4, maxTokens: 512 },
      stream: false,
    });

    expect(completion.choices[0]?.message.content).toBe("Final answer: 42");
    expect(fake.streamed.length).toBe(3);

    const round0Tools = (
      fake.streamed[0].tools as { function: { name: string } }[]
    ).map((t) => t.function.name);
    const round1Tools = (
      fake.streamed[1].tools as { function: { name: string } }[]
    ).map((t) => t.function.name);

    expect(round0Tools).toStrictEqual(["unlock_feature"]);
    expect(round1Tools).toStrictEqual(["unlock_feature", "secret_action"]);
  });

  it("prunes and summarizes load_skill outputs uniformly like any other tool in turnContext", async () => {
    const skillInstructions = "IMPORTANT SKILL RULE: ".repeat(80);
    const bulkySearch = "NOISY SEARCH RESULT: ".repeat(120);

    const rounds: ToolRoundRecord[] = [
      {
        round: 0,
        assistantMessage: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_skill",
              type: "function",
              function: { name: "load_skill", arguments: '{"name":"pdf"}' },
            },
            {
              id: "call_search",
              type: "function",
              function: { name: "search_db", arguments: '{"query":"x"}' },
            },
          ],
        },
        toolMessages: [
          {
            toolName: "load_skill",
            message: {
              role: "tool",
              tool_call_id: "call_skill",
              content: skillInstructions,
            },
          },
          {
            toolName: "search_db",
            message: {
              role: "tool",
              tool_call_id: "call_search",
              content: bulkySearch,
            },
          },
        ],
      },
      {
        round: 1,
        assistantMessage: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_recent",
              type: "function",
              function: {
                name: "calculator",
                arguments: '{"expression":"1+1"}',
              },
            },
          ],
        },
        toolMessages: [
          {
            toolName: "calculator",
            message: {
              role: "tool",
              tool_call_id: "call_recent",
              content: "2",
            },
          },
        ],
      },
    ];

    const pruned = await prepareTurnMessages({
      baseMessages: [{ role: "user", content: "Do the task" }],
      rounds,
      summaryState: null,
      toolDefsTokens: 50,
      chatMaxTokens: 200,
      roundIndex: 2,
      context: {
        contextWindow: 1200,
        reserveTokens: 300,
        keepRecentRounds: 1,
      },
    });

    const toolMsgs = pruned.messages.filter((m) => m.role === "tool");
    const skillMsg = toolMsgs.find((m) => m.tool_call_id === "call_skill");
    const searchMsg = toolMsgs.find((m) => m.tool_call_id === "call_search");

    expect(typeof skillMsg?.content).toBe("string");
    expect(skillMsg?.content).toContain(
      '[Mid-turn context guard: output of "load_skill"',
    );
    expect(typeof searchMsg?.content).toBe("string");
    expect(searchMsg?.content).toContain(
      '[Mid-turn context guard: output of "search_db"',
    );

    const promptsSeen: string[] = [];
    const summarized = await prepareTurnMessages({
      baseMessages: [{ role: "user", content: "Do the task" }],
      rounds,
      summaryState: null,
      toolDefsTokens: 50,
      chatMaxTokens: 200,
      roundIndex: 2,
      context: {
        contextWindow: 1200,
        reserveTokens: 300,
        keepRecentRounds: 1,
        summarize: true,
      },
      summarize: async (prompt) => {
        promptsSeen.push(prompt);
        return "Summary: loaded pdf skill and searched DB.";
      },
    });

    expect(promptsSeen.length).toBe(1);
    expect(promptsSeen[0]).toContain("tool_result[load_skill]:");
    expect(summarized.compactionInfo?.strategy).toBe("summarize");
    expect(
      summarized.messages.some(
        (m) =>
          m.role === "assistant" &&
          typeof m.content === "string" &&
          m.content.includes("Summary: loaded pdf skill and searched DB."),
      ),
    ).toBe(true);
  });
});

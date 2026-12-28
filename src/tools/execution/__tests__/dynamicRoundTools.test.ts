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

  it("preserves protectedToolNames verbatim across pruning, rolling summarization, kept truncation, and last-resort dropping", async () => {
    const skillInstructions = "IMPORTANT SKILL RULE: ".repeat(50);
    const bulkySearch = "NOISY SEARCH RESULT: ".repeat(140);

    const makeRound = (
      round: number,
      calls: { id: string; name: string; args: string; output: string }[],
    ): ToolRoundRecord => ({
      round,
      assistantMessage: {
        role: "assistant",
        content: null,
        tool_calls: calls.map((c) => ({
          id: c.id,
          type: "function" as const,
          function: { name: c.name, arguments: c.args },
        })),
      },
      toolMessages: calls.map((c) => ({
        toolName: c.name,
        message: {
          role: "tool" as const,
          tool_call_id: c.id,
          content: c.output,
        },
      })),
    });

    const baseRounds: ToolRoundRecord[] = [
      makeRound(0, [
        {
          id: "call_skill_pdf",
          name: "load_skill",
          args: '{"name":"pdf"}',
          output: skillInstructions,
        },
        {
          id: "call_search_0",
          name: "search_db",
          args: '{"query":"x"}',
          output: bulkySearch,
        },
      ]),
      makeRound(1, [
        {
          id: "call_recent",
          name: "calculator",
          args: '{"expression":"1+1"}',
          output: "2",
        },
      ]),
    ];

    // 1. Prune mode: load_skill stays verbatim while sibling search_db is masked.
    const pruned = await prepareTurnMessages({
      baseMessages: [{ role: "user", content: "Do the task" }],
      rounds: baseRounds,
      summaryState: null,
      toolDefsTokens: 50,
      chatMaxTokens: 200,
      roundIndex: 2,
      context: {
        contextWindow: 1500,
        reserveTokens: 300,
        keepRecentRounds: 1,
        protectedToolNames: ["load_skill"],
      },
    });

    const prunedToolMsgs = pruned.messages.filter((m) => m.role === "tool");
    const prunedSkill = prunedToolMsgs.find(
      (m) => m.tool_call_id === "call_skill_pdf",
    );
    const prunedSearch = prunedToolMsgs.find(
      (m) => m.tool_call_id === "call_search_0",
    );
    expect(prunedSkill?.content).toBe(skillInstructions);
    expect(typeof prunedSearch?.content).toBe("string");
    expect(prunedSearch?.content).toContain(
      '[Mid-turn context guard: output of "search_db"',
    );

    // 2. Summarize mode: Round 0 is summarized AND load_skill is pinned verbatim in the bridge.
    const summarized = await prepareTurnMessages({
      baseMessages: [{ role: "user", content: "Do the task" }],
      rounds: baseRounds,
      summaryState: null,
      toolDefsTokens: 50,
      chatMaxTokens: 200,
      roundIndex: 2,
      context: {
        contextWindow: 1500,
        reserveTokens: 300,
        keepRecentRounds: 1,
        summarize: true,
        protectedToolNames: ["load_skill"],
      },
      summarize: async () => "Summary: loaded pdf skill and searched DB.",
    });

    expect(summarized.compactionInfo?.strategy).toBe("summarize");
    const bridgeUser = summarized.messages.find(
      (m) =>
        m.role === "user" &&
        typeof m.content === "string" &&
        m.content.includes("Pinned tool outputs preserved verbatim"),
    );
    expect(typeof bridgeUser?.content).toBe("string");
    expect(bridgeUser?.content).toContain(
      '[Pinned verbatim output of "load_skill" from round 1]',
    );
    expect(bridgeUser?.content).toContain(skillInstructions.trim());
    expect(bridgeUser?.content).not.toContain("NOISY SEARCH RESULT:");

    // 3. Multi-round dedup: reloaded skill keeps latest; skill already in recent round isn't duplicated.
    const dedupRounds: ToolRoundRecord[] = [
      makeRound(0, [
        {
          id: "r0_pdf",
          name: "load_skill",
          args: '{"name":"pdf"}',
          output: "OLD_PDF_RULES ".repeat(20),
        },
        {
          id: "r0_csv",
          name: "load_skill",
          args: '{"name":"csv"}',
          output: "CSV_RULES_V1 ".repeat(20),
        },
      ]),
      makeRound(1, [
        {
          id: "r1_pdf",
          name: "load_skill",
          args: '{"name":"pdf"}',
          output: "NEW_PDF_RULES ".repeat(20),
        },
        {
          id: "r1_noise",
          name: "search_db",
          args: '{"q":"big"}',
          output: bulkySearch,
        },
      ]),
      makeRound(2, [
        {
          id: "r2_csv",
          name: "load_skill",
          args: '{"name":"csv"}',
          output: "CSV_RULES_V2 ".repeat(20),
        },
      ]),
    ];

    const deduped = await prepareTurnMessages({
      baseMessages: [{ role: "user", content: "Multi-skill job" }],
      rounds: dedupRounds,
      summaryState: null,
      toolDefsTokens: 50,
      chatMaxTokens: 200,
      roundIndex: 3,
      context: {
        contextWindow: 1500,
        reserveTokens: 300,
        keepRecentRounds: 1,
        summarize: true,
        protectedToolNames: ["load_skill"],
      },
      summarize: async () => "Summary through round 2.",
    });

    const dedupBridge = deduped.messages.find(
      (m) =>
        m.role === "user" &&
        typeof m.content === "string" &&
        m.content.includes("Pinned tool outputs preserved verbatim"),
    );
    expect(typeof dedupBridge?.content).toBe("string");
    expect(dedupBridge?.content).toContain(
      '[Pinned verbatim output of "load_skill" from round 2]',
    );
    expect(dedupBridge?.content).toContain("NEW_PDF_RULES");
    expect(dedupBridge?.content).not.toContain("OLD_PDF_RULES");
    // csv is already verbatim in recent round 2, so it must not be duplicated in the bridge.
    expect(dedupBridge?.content).not.toContain("CSV_RULES_V1");

    // 4. Kept-round truncation: truncates bulky search_db while keeping load_skill intact.
    const keptOnly: ToolRoundRecord[] = [
      makeRound(0, [
        {
          id: "k_skill",
          name: "load_skill",
          args: '{"name":"pdf"}',
          output: "KEEP_EXACT_RULE ".repeat(30),
        },
        {
          id: "k_search",
          name: "search_db",
          args: '{"q":"huge"}',
          output: "GIANT_PAYLOAD ".repeat(300),
        },
      ]),
    ];

    const truncated = await prepareTurnMessages({
      baseMessages: [{ role: "user", content: "Truncate test" }],
      rounds: keptOnly,
      summaryState: null,
      toolDefsTokens: 50,
      chatMaxTokens: 200,
      roundIndex: 1,
      context: {
        contextWindow: 1200,
        reserveTokens: 300,
        keepRecentRounds: 1,
        protectedToolNames: ["load_skill"],
      },
    });

    expect(truncated.compactionInfo?.strategy).toBe("truncate");
    expect(truncated.compactionInfo?.truncatedResults).toBe(1);
    const truncTools = truncated.messages.filter((m) => m.role === "tool");
    expect(truncTools.find((m) => m.tool_call_id === "k_skill")?.content).toBe(
      "KEEP_EXACT_RULE ".repeat(30),
    );
    const truncatedSearch = truncTools.find(
      (m) => m.tool_call_id === "k_search",
    )?.content;
    expect(typeof truncatedSearch).toBe("string");
    expect((truncatedSearch as string).length).toBeLessThan(
      "GIANT_PAYLOAD ".repeat(300).length,
    );

    // 5. Last-resort dropping: drops unprotected older rounds before protected round 0.
    const dropRounds: ToolRoundRecord[] = [
      makeRound(0, [
        {
          id: "d_skill",
          name: "load_skill",
          args: '{"name":"pdf"}',
          output: "PINNED_SKILL_BODY ".repeat(25),
        },
      ]),
      makeRound(1, [
        {
          id: "d_unprot_1",
          name: "search_db",
          args: '{"q":"1"}',
          output: "A ".repeat(300),
        },
      ]),
      makeRound(2, [
        {
          id: "d_unprot_2",
          name: "search_db",
          args: '{"q":"2"}',
          output: "B ".repeat(300),
        },
      ]),
      makeRound(3, [
        {
          id: "d_recent",
          name: "calculator",
          args: '{"expression":"2+2"}',
          output: "4",
        },
      ]),
    ];

    const dropped = await prepareTurnMessages({
      baseMessages: [{ role: "user", content: "Drop priority test" }],
      rounds: dropRounds,
      summaryState: null,
      toolDefsTokens: 50,
      chatMaxTokens: 50,
      roundIndex: 4,
      context: {
        contextWindow: 330,
        reserveTokens: 50,
        keepRecentRounds: 1,
        protectedToolNames: ["load_skill"],
      },
    });

    expect(dropped.compactionInfo?.droppedToolRounds).toBeGreaterThanOrEqual(1);
    const remainingToolIds = dropped.messages
      .filter((m) => m.role === "tool")
      .map((m) => m.tool_call_id);
    expect(remainingToolIds).toContain("d_skill");
    expect(remainingToolIds).not.toContain("d_unprot_1");
  });
});

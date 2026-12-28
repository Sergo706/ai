import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  INTEGRATION_PG_URL,
  INTEGRATION_REDIS_URL,
} from "../../../test/integration.setup";
import { loadConfig, type LoadedConfig } from "../../../test/test-utils/config";
import { libLogger } from "../../../test/test-utils/logger";
import {
  createTempSkillWorkspace,
  type TempSkillWorkspace,
} from "../../../test/test-utils/skillFixtures";
import {
  delta,
  embeddingFake,
  finishOnly,
  installEmbeddingFake,
  installStreamFake,
  routedFake,
  toolCallDelta,
} from "../../../test/test-utils/streamLlm";
import type { ToolSpec } from "../../tools/toolRegistry";

function toolNamesOf(body: Record<string, unknown>): string[] {
  const tools = (body.tools ?? []) as {
    type: string;
    function?: { name: string };
  }[];
  return tools
    .filter(
      (t): t is { type: "function"; function: { name: string } } =>
        t.type === "function" && t.function !== undefined,
    )
    .map((t) => t.function.name);
}

describe("agent skills stateless continuity (PostgreSQL + Redis integration)", () => {
  let env: LoadedConfig | undefined;
  let ws: TempSkillWorkspace | undefined;

  beforeAll(async () => {
    env = await loadConfig({
      dialect: "pg",
      pgUrl: INTEGRATION_PG_URL,
      redisUrl: INTEGRATION_REDIS_URL,
      logger: libLogger,
    });
    ws = await createTempSkillWorkspace("ai-skills-pg-");
  });

  beforeEach(async () => {
    await env?.truncate();
  });

  afterAll(async () => {
    await ws?.cleanup();
    await env?.cleanup();
  });

  it("preserves skill activation statelessly across persisted Postgres turns without DB schema changes", async () => {
    if (env === undefined || ws === undefined) {
      throw new Error("Integration test harness did not initialize.");
    }
    const { createAgent } = await import("../createAgent");
    const { loadSkillFromDir } = await import("../../skills");
    const { LOAD_SKILL_TOOL, READ_SKILL_RESOURCE_TOOL } =
      await import("../../skills/tools/definitions");

    const skillDir = await ws.addSkill({
      dirName: "analytics-kit",
      skillMd: [
        "---",
        "name: analytics-kit",
        "description: Run analytics queries and read metric definitions.",
        "---",
        "# Analytics Kit",
        "Always check references/metrics.md before calling query_metrics.",
      ].join("\n"),
      files: [{ path: "references/metrics.md", content: "ARR = MRR * 12." }],
    });

    const queryMetrics: ToolSpec = {
      name: "query_metrics",
      definitions: {
        type: "function",
        function: {
          name: "query_metrics",
          description: "Query metric value",
          parameters: {
            type: "object",
            properties: { metric: { type: "string" } },
            required: ["metric"],
          },
        },
      },
      make: () => async (args) => ({
        metric: String(args.metric),
        value: 120_000,
      }),
    };

    const analyticsSkill = await loadSkillFromDir(skillDir, {
      tools: [queryMetrics],
    });

    installEmbeddingFake(env.mod.aiClients("embedding"), embeddingFake(8));

    const fake = routedFake({
      streams: [
        // Turn 1, Round 0: load skill
        [
          toolCallDelta(
            0,
            "pg_c1",
            LOAD_SKILL_TOOL,
            '{"name":"analytics-kit"}',
            "tool_calls",
          ),
        ],
        // Turn 1, Round 1: read reference
        [
          toolCallDelta(
            0,
            "pg_c2",
            READ_SKILL_RESOURCE_TOOL,
            '{"skill":"analytics-kit","path":"references/metrics.md"}',
            "tool_calls",
          ),
        ],
        [delta("ARR is MRR * 12.", "stop"), finishOnly("stop")],
        // Turn 2 on a brand-new Agent instance (simulating another replica):
        // calls query_metrics immediately on Round 0!
        [
          toolCallDelta(
            0,
            "pg_c3",
            "query_metrics",
            '{"metric":"ARR"}',
            "tool_calls",
          ),
        ],
        [delta("Current ARR is 120000.", "stop"), finishOnly("stop")],
      ],
    });
    installStreamFake(env.mod.aiClients("default"), fake);

    // Replica 1
    const agent1 = await createAgent({
      model: { model: "test-model" },
      systemInstructions: "You are an analytics assistant.",
      skills: { specs: [analyticsSkill] },
      conversation: { persist: true },
    });

    const turn1 = await agent1.complete({
      userId: "pg_user_1",
      message: "How is ARR defined?",
    });
    await agent1.close();

    expect(turn1.text).toBe("ARR is MRR * 12.");
    expect(turn1.conversationId).toBe(1);
    expect(toolNamesOf(fake.streamed[0])).toStrictEqual([LOAD_SKILL_TOOL]);
    expect(toolNamesOf(fake.streamed[1])).toStrictEqual([
      LOAD_SKILL_TOOL,
      READ_SKILL_RESOURCE_TOOL,
      "query_metrics",
    ]);

    // Replica 2 (fresh in-memory agent instance, zero shared memory)
    const agent2 = await createAgent({
      model: { model: "test-model" },
      systemInstructions: "You are an analytics assistant.",
      skills: { specs: [analyticsSkill] },
      conversation: { persist: true },
    });

    const turn2 = await agent2.complete({
      userId: "pg_user_1",
      conversationId: turn1.conversationId,
      message: "Now fetch ARR.",
    });
    await agent2.close();

    expect(turn2.text).toBe("Current ARR is 120000.");
    expect(toolNamesOf(fake.streamed[3])).toStrictEqual([
      LOAD_SKILL_TOOL,
      READ_SKILL_RESOURCE_TOOL,
      "query_metrics",
    ]);
    expect(turn2.toolsUsed).toStrictEqual(["query_metrics"]);
  });
});

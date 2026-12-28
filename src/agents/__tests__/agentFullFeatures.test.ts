import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStdioMcpFixture,
  type McpStdioFixtureHandle,
} from "../../../test/test-utils/mcpStdioServer";
import {
  createTempSkillWorkspace,
  TINY_PNG_BUFFER,
  type TempSkillWorkspace,
} from "../../../test/test-utils/skillFixtures";
import {
  completionOf,
  delta,
  embeddingFake,
  finishOnly,
  installEmbeddingFake,
  installStreamFake,
  routedFake,
  toolCallDelta,
} from "../../../test/test-utils/streamLlm";
import type { TraceExtension } from "../../chat/traceCollector";
import { aiClients } from "../../config/config";
import { createLocalScriptRunner, loadSkillFromDir } from "../../skills";
import {
  LOAD_SKILL_TOOL,
  READ_SKILL_RESOURCE_TOOL,
  RUN_SKILL_SCRIPT_TOOL,
} from "../../skills/tools/definitions";
import type { ToolSpec } from "../../tools/toolRegistry";
import type { ToolContextCompactionInfo } from "../../types/ToolExecutionTypes";
import { createAgent } from "../createAgent";

function advertisedToolNames(body: Record<string, unknown>): string[] {
  const list = (body.tools ?? []) as {
    type: string;
    function?: { name: string };
  }[];
  return list
    .filter(
      (item): item is { type: "function"; function: { name: string } } =>
        item.type === "function" && item.function !== undefined,
    )
    .map((item) => item.function.name);
}

describe("createAgent full-features regression suite", () => {
  const workspaces: TempSkillWorkspace[] = [];
  const mcpFixtures: McpStdioFixtureHandle[] = [];

  afterEach(async () => {
    while (mcpFixtures.length > 0) {
      mcpFixtures.pop()?.cleanup();
    }
    while (workspaces.length > 0) {
      const ws = workspaces.pop();
      if (ws !== undefined) await ws.cleanup();
    }
  });

  it("coordinates skills, MCP, common/custom tools, attachments, media, runs, mid-turn & cross-turn compaction, and semanticCache end-to-end", async () => {
    const ws = await createTempSkillWorkspace("ai-full-features-");
    workspaces.push(ws);

    const workDirA = path.join(ws.rootDir, "..", "work-a");
    const workDirB = path.join(ws.rootDir, "..", "work-b");
    await mkdir(workDirA, { recursive: true });
    await mkdir(workDirB, { recursive: true });

    const studioSkillDir = await ws.addSkill({
      dirName: "video-studio",
      skillMd: [
        "---",
        "name: video-studio",
        "description: Produce videos with assets, scripts, and studio tools.",
        "---",
        `# Studio Guide\n${"Always inspect storyboard frames carefully before rendering. ".repeat(40)}`,
      ].join("\n"),
      files: [
        {
          path: "references/checklist.md",
          content: "1. Verify audio.\n2. Verify PNG.",
        },
        { path: "assets/frame.png", content: TINY_PNG_BUFFER },
        {
          path: "scripts/measure.mjs",
          content:
            "console.log(JSON.stringify({ cwd: process.cwd(), arg: process.argv[2] }));\n",
        },
      ],
    });

    const communityDir = path.join(ws.rootDir, "..", "community-skills");
    await mkdir(path.join(communityDir, "copy-polish"), { recursive: true });
    await writeFile(
      path.join(communityDir, "copy-polish", "SKILL.md"),
      "---\nname: copy-polish\ndescription: Tighten copy.\n---\nKeep lines crisp.",
      "utf8",
    );

    interface AgentMeta {
      tenant: string;
      stage: string;
    }

    const sharedTtsTool: ToolSpec<AgentMeta> = {
      name: "shared_tts",
      definitions: {
        type: "function",
        function: {
          name: "shared_tts",
          description: "Synthesize narration",
          parameters: {
            type: "object",
            properties: { line: { type: "string" } },
            required: ["line"],
          },
        },
      },
      make: (ctx) => async (args) => ({
        spoken: String(args.line),
        tenant: ctx.meta?.tenant,
        stage: ctx.meta?.stage,
      }),
    };

    const gatedCustomTool: ToolSpec<AgentMeta> = {
      name: "publish_job",
      requireConfirmation: true,
      definitions: {
        type: "function",
        function: {
          name: "publish_job",
          description: "Publish final job",
          parameters: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },
      },
      make: (ctx) => async (args) => ({
        published: String(args.id),
        stage: ctx.meta?.stage,
      }),
    };

    const studioSkill = await loadSkillFromDir<AgentMeta>(studioSkillDir, {
      tools: [sharedTtsTool],
    });

    const mcpFixture = createStdioMcpFixture({
      namespace: "ext",
      tools: [
        {
          name: "probe_media",
          description: "Probe media metadata via real stdio MCP server",
          result: `1080x1920 30fps ${"stream_meta ".repeat(140)}`,
        },
      ],
    });
    mcpFixtures.push(mcpFixture);

    let currentCwd = workDirA;
    const onCompactSpy = vi.fn((_info: ToolContextCompactionInfo) => {});
    const onConfirmSpy = vi.fn(async () => true);

    let toolEndCount = 0;
    const stepCounterExt: TraceExtension<{ toolStepCount: number }> = {
      apply: (event) => {
        if (event.type === "tool_end") toolEndCount += 1;
      },
      toTrace: () => ({ toolStepCount: toolEndCount }),
    };

    installEmbeddingFake(aiClients("embedding"), embeddingFake(8));

    const fake = routedFake({
      streams: [
        // Turn 1 (streaming with runs + attachment + MCP + common + custom confirm + skill + mid-turn summarize):
        // Round 0: load_skill + calculator + ext__probe_media + publish_job (requires confirmation)
        [
          toolCallDelta(
            0,
            "t1_r0_1",
            LOAD_SKILL_TOOL,
            '{"name":"video-studio"}',
          ),
          toolCallDelta(1, "t1_r0_2", "calculator", '{"expression":"6 * 7"}'),
          toolCallDelta(2, "t1_r0_3", "ext__probe_media", "{}"),
          toolCallDelta(
            3,
            "t1_r0_4",
            "publish_job",
            '{"id":"job-1"}',
            "tool_calls",
          ),
        ],
        // Round 1: read ./references/checklist.md + assets/frame.png + run scripts/measure.mjs + unlocked shared_tts
        [
          toolCallDelta(
            0,
            "t1_r1_1",
            READ_SKILL_RESOURCE_TOOL,
            '{"skill":"video-studio","path":"./references/checklist.md"}',
          ),
          toolCallDelta(
            1,
            "t1_r1_2",
            READ_SKILL_RESOURCE_TOOL,
            '{"skill":"video-studio","path":"assets/frame.png"}',
          ),
          toolCallDelta(
            2,
            "t1_r1_3",
            RUN_SKILL_SCRIPT_TOOL,
            '{"skill":"video-studio","script":"scripts/measure.mjs","args":["scene-1"]}',
          ),
          toolCallDelta(
            3,
            "t1_r1_4",
            "shared_tts",
            '{"line":"Intro line"}',
            "tool_calls",
          ),
        ],
        // Round 2 (mid-turn turnContext summarizes Round 0!): final answer for Turn 1
        [delta("Turn 1 complete: 42.", "stop"), finishOnly("stop")],

        // Turn 2: pure Q&A (no scripts) -> stored for semantic cache hit on Turn 3
        [delta("Cached plain answer.", "stop"), finishOnly("stop")],

        // Turn 4 (after cross-turn compaction folds Turn 1!): fresh answer + per-turn extra skill
        [
          delta("Turn 4 after compaction and refresh.", "stop"),
          finishOnly("stop"),
        ],
      ],
      completions: [
        // Completion 0: mid-turn turnContext summary of Round 0 (during Turn 1 Round 2)
        completionOf(
          "Mid-turn summary: loaded video-studio, computed 42, probed 1080x1920.",
        ),
        // Completion 1: cross-turn compaction summary (during Turn 4)
        completionOf(
          "Conversation summary: produced video job-1 and answered plain question.",
        ),
      ],
    });
    installStreamFake(aiClients("default"), fake);

    const agent = await createAgent<AgentMeta>({
      model: {
        model: "test-model",
        maxTokens: 256,
        tools: {
          maxRounds: 8,
          maxCalls: 20,
          media: {
            images: { enabled: true },
            documents: { enabled: true },
          },
          context: {
            contextWindow: 3000,
            reserveTokens: 300,
            keepRecentRounds: 1,
            summarize: true,
            onCompact: onCompactSpy,
          },
        },
      },
      systemInstructions: "Full-feature assistant.",
      meta: { tenant: "acme", stage: "staging" },
      tools: {
        common: ["calculator"],
        specs: [gatedCustomTool],
        mcp: [mcpFixture.config],
      },
      skills: {
        mode: "on-demand",
        specs: [studioSkill],
        dirs: [communityDir],
        scriptRunner: createLocalScriptRunner({ cwd: () => currentCwd }),
        toolPolicies: {
          loadSkill: { cache: { ttl: 300, scoped: true } },
        },
      },
      attachments: {
        documents: { enabled: true },
        images: { enabled: true },
        audio: { enabled: false },
      },
      conversation: { persist: true },
      runs: { kind: "chat", name: "full-regression", registry: true },
      compaction: {
        tokenThreshold: 200,
        keepRecentMessages: 2,
        maxTokens: 256,
        temperature: 0.2,
      },
      semanticCache: {
        similarity: 0.9,
        windowHours: 24,
      },
      trace: [stepCounterExt],
    });

    try {
      expect(agent.skills?.catalog.map((s) => s.name)).toStrictEqual([
        "video-studio",
        "copy-polish",
      ]);

      // --- Turn 1: stream via agent.chat() with attachment, user context, meta override, and onConfirm ---
      const csvAttachment = new File(["k,v\nx,1\n"], "metrics.csv", {
        type: "text/csv",
      });
      const turn1Stream = await agent.chat({
        userId: "full_u1",
        message: "Build video job-1 using attached metrics",
        files: [csvAttachment],
        meta: { stage: "prod" },
        user: { locale: "en-US", timezone: "UTC" },
        onConfirm: onConfirmSpy,
      });

      const frameTypes: string[] = [];
      for await (const f of turn1Stream.frames) {
        frameTypes.push(f.type);
      }
      const turn1 = await turn1Stream.done;

      expect(turn1.text).toBe("Turn 1 complete: 42.");
      expect(typeof turn1.runId).toBe("string");
      expect(turn1.conversationId).toBe(1);
      expect(turn1.cached).toBe(false);
      expect(onConfirmSpy).toHaveBeenCalledTimes(1);
      expect(onCompactSpy.mock.calls.map(([info]) => info)).toMatchObject([
        {
          round: 2,
          strategy: "summarize",
          summarizedThroughRound: 0,
        },
      ]);
      expect(frameTypes[0]).toBe("init");
      expect(frameTypes[frameTypes.length - 1]).toBe("done");
      expect(turn1.trace?.toolStepCount).toBe(8);
      expect([...turn1.toolsUsed].sort()).toStrictEqual([
        "calculator",
        "ext__probe_media",
        LOAD_SKILL_TOOL,
        "publish_job",
        READ_SKILL_RESOURCE_TOOL,
        RUN_SKILL_SCRIPT_TOOL,
        "shared_tts",
      ]);

      // Verify Round 0 had base tools + MCP + load_skill only (no unlocked skill tools yet).
      expect(advertisedToolNames(fake.streamed[0])).toStrictEqual([
        "calculator",
        "publish_job",
        "ext__probe_media",
        LOAD_SKILL_TOOL,
      ]);
      // Verify Round 1 unlocked read_skill_resource, run_skill_script, and shared_tts.
      expect(advertisedToolNames(fake.streamed[1])).toStrictEqual([
        "calculator",
        "publish_job",
        "ext__probe_media",
        LOAD_SKILL_TOOL,
        READ_SKILL_RESOURCE_TOOL,
        RUN_SKILL_SCRIPT_TOOL,
        "shared_tts",
      ]);
      // Verify Round 2 received the forwarded PNG asset image part, mid-turn
      // summary bridge (summarizing Round 0), and verbatim Round 1 tool outputs
      // proving ./ normalization, scripts/ prefix normalization, dynamic cwd,
      // and per-turn meta override inside skill-unlocked tools.
      const r2Msgs = fake.streamed[2].messages as {
        role: string;
        content: unknown;
      }[];
      expect(
        r2Msgs.some(
          (m) =>
            m.role === "user" &&
            Array.isArray(m.content) &&
            m.content.some((p: { type?: string }) => p.type === "image_url"),
        ),
      ).toBe(true);
      expect(
        r2Msgs.some(
          (m) =>
            m.role === "assistant" &&
            typeof m.content === "string" &&
            m.content.includes("[Mid-turn working summary through round 1]"),
        ),
      ).toBe(true);
      expect(
        r2Msgs.some(
          (m) =>
            m.role === "user" &&
            typeof m.content === "string" &&
            m.content.includes(
              '[Pinned verbatim output of "load_skill" from round 1]',
            ) &&
            m.content.includes(
              "Always inspect storyboard frames carefully before rendering.",
            ),
        ),
      ).toBe(true);
      const r2ToolContents = r2Msgs
        .filter(
          (m): m is { role: "tool"; content: string } =>
            m.role === "tool" && typeof m.content === "string",
        )
        .map((m) => m.content);
      expect(r2ToolContents.some((c) => c.includes("1. Verify audio."))).toBe(
        true,
      );
      expect(
        r2ToolContents.some(
          (c) => c.includes(workDirA) && c.includes("scene-1"),
        ),
      ).toBe(true);
      expect(
        r2ToolContents.some(
          (c) => c.includes('"tenant":"acme"') && c.includes('"stage":"prod"'),
        ),
      ).toBe(true);

      // --- Turn 2: plain Q&A (populates semanticCache) ---
      const turn2 = await agent.complete({
        userId: "full_u1",
        conversationId: turn1.conversationId,
        message: "What is our SLA?",
      });
      expect(turn2.text).toBe("Cached plain answer.");
      expect(turn2.cached).toBe(false);

      // --- Turn 3: exact repeat of Turn 2 hits semanticCache ---
      const turn3 = await agent.complete({
        userId: "full_u1",
        conversationId: turn1.conversationId,
        message: "What is our SLA?",
      });
      expect(turn3.cached).toBe(true);
      expect(turn3.text).toBe("Cached plain answer.");

      // --- Dynamic cwd change + refresh() reloading loadSkillFromDir spec on disk ---
      currentCwd = workDirB;
      await writeFile(
        path.join(studioSkillDir, "SKILL.md"),
        "---\nname: video-studio\ndescription: Updated studio v2.\n---\nUpdated v2 body.",
        "utf8",
      );
      await agent.skills?.refresh();
      expect(agent.skills?.catalog[0]?.description).toBe("Updated studio v2.");

      // --- Turn 4: triggers cross-turn compaction (folding Turn 1 past watermark),
      // drops video-studio's shared_tts back to on-demand, and activates per-turn extra skill! ---
      const turn4 = await agent.complete({
        userId: "full_u1",
        conversationId: turn1.conversationId,
        message: "Switch to brand copy",
        skills: {
          exclude: ["copy-polish"],
          extra: [
            {
              name: "launch-voice",
              description: "Launch tone.",
              instructions: "Use bold launch tone.",
            },
          ],
          activate: ["launch-voice"],
        },
      });

      expect(turn4.text).toBe("Turn 4 after compaction and refresh.");
      expect(turn4.cached).toBe(false);
      // Both mid-turn summary (1) and cross-turn compaction summary (2) ran!
      expect(fake.completed.length).toBe(2);
      // Turn 4 Round 0 no longer exposes video-studio's unlocked tools (compacted away!),
      // and injected launch-voice eagerly into the system prompt.
      expect(advertisedToolNames(fake.streamed[4])).toStrictEqual([
        "calculator",
        "publish_job",
        "ext__probe_media",
        LOAD_SKILL_TOOL,
      ]);
      const turn4System = (
        fake.streamed[4].messages as { role: string; content: string }[]
      )[0].content;
      expect(turn4System).toContain("Use bold launch tone.");
      expect(turn4System).toContain("Updated studio v2.");
      expect(turn4System).not.toContain("copy-polish");
    } finally {
      await agent.close();
    }
  });
});

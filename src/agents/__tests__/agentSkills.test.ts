import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
import { aiClients } from "../../config/config";
import { createLocalScriptRunner, loadSkillFromDir } from "../../skills";
import {
  LOAD_SKILL_TOOL,
  READ_SKILL_RESOURCE_TOOL,
  RUN_SKILL_SCRIPT_TOOL,
} from "../../skills/tools/definitions";
import type { ToolSpec } from "../../tools/toolRegistry";
import { createAgent } from "../createAgent";

function extractToolNames(body: Record<string, unknown>): string[] {
  const list = (body.tools ?? []) as {
    type: string;
    function?: { name: string };
  }[];
  return list
    .filter(
      (t): t is { type: "function"; function: { name: string } } =>
        t.type === "function" && t.function !== undefined,
    )
    .map((t) => t.function.name);
}

describe("createAgent with skills", () => {
  const workspaces: TempSkillWorkspace[] = [];

  const makeWorkspace = async (): Promise<TempSkillWorkspace> => {
    const ws = await createTempSkillWorkspace();
    workspaces.push(ws);
    return ws;
  };

  afterEach(async () => {
    while (workspaces.length > 0) {
      const ws = workspaces.pop();
      if (ws !== undefined) await ws.cleanup();
    }
  });

  it("runs full on-demand progressive disclosure, asset image parsing, script execution, and stateless Turn 2 continuity", async () => {
    const ws = await makeWorkspace();
    const skillDir = await ws.addSkill({
      dirName: "storyboard",
      skillMd: [
        "---",
        "name: storyboard",
        "description: Create illustrated storyboards.",
        "---",
        "# Storyboard Rules",
        "Inspect assets/frame.png and run scripts/count.mjs.",
      ].join("\n"),
      files: [
        { path: "assets/frame.png", content: TINY_PNG_BUFFER },
        {
          path: "scripts/count.mjs",
          content: "console.log('panels:' + process.argv[2]);\n",
        },
      ],
    });

    const renderPanel: ToolSpec<{ workspace: string }> = {
      name: "render_panel",
      definitions: {
        type: "function",
        function: {
          name: "render_panel",
          description: "Render one panel",
          parameters: {
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
          },
        },
      },
      make: (ctx) => async (args) => ({
        rendered: String(args.title),
        workspace: ctx.meta?.workspace,
      }),
    };

    const storyboardSkill = await loadSkillFromDir<{ workspace: string }>(
      skillDir,
      { tools: [renderPanel] },
    );

    installEmbeddingFake(aiClients("embedding"), embeddingFake(8));

    const fake = routedFake({
      streams: [
        // Turn 1, Round 0: call load_skill("storyboard")
        [
          toolCallDelta(
            0,
            "t1_c1",
            LOAD_SKILL_TOOL,
            '{"name":"storyboard"}',
            "tool_calls",
          ),
        ],
        // Turn 1, Round 1: read PNG asset, run script, and call unlocked render_panel
        [
          toolCallDelta(
            0,
            "t1_c2",
            READ_SKILL_RESOURCE_TOOL,
            '{"skill":"storyboard","path":"assets/frame.png"}',
          ),
          toolCallDelta(
            1,
            "t1_c3",
            RUN_SKILL_SCRIPT_TOOL,
            '{"skill":"storyboard","script":"count.mjs","args":["12"]}',
          ),
          toolCallDelta(
            2,
            "t1_c4",
            "render_panel",
            '{"title":"Intro"}',
            "tool_calls",
          ),
        ],
        // Turn 1, Round 2: final answer
        [delta("Built 12 panels.", "stop"), finishOnly("stop")],
        // Turn 2, Round 0: directly call unlocked render_panel WITHOUT reloading skill!
        [
          toolCallDelta(
            0,
            "t2_c1",
            "render_panel",
            '{"title":"Outro"}',
            "tool_calls",
          ),
        ],
        // Turn 2, Round 1: final answer
        [delta("Updated Outro.", "stop"), finishOnly("stop")],
      ],
    });
    installStreamFake(aiClients("default"), fake);

    const agent = await createAgent<{ workspace: string }>({
      model: {
        model: "test-model",
        tools: {
          media: { images: { enabled: true } },
        },
      },
      systemInstructions: "You are a helpful assistant.",
      meta: { workspace: ws.rootDir },
      skills: {
        mode: "on-demand",
        specs: [storyboardSkill],
        scriptRunner: createLocalScriptRunner({ cwd: ws.rootDir }),
      },
      conversation: { persist: true },
    });

    try {
      expect(agent.skills?.catalog.map((c) => c.name)).toStrictEqual([
        "storyboard",
      ]);

      const turn1 = await agent.complete({
        userId: "user_1",
        message: "Make a storyboard",
      });

      expect(turn1.text).toBe("Built 12 panels.");
      expect(turn1.conversationId).toBe(1);
      expect([...turn1.toolsUsed].sort()).toStrictEqual([
        LOAD_SKILL_TOOL,
        READ_SKILL_RESOURCE_TOOL,
        "render_panel",
        RUN_SKILL_SCRIPT_TOOL,
      ]);

      // Turn 1 Round 0 had ONLY load_skill + <available_skills> in system prompt.
      expect(extractToolNames(fake.streamed[0])).toStrictEqual([
        LOAD_SKILL_TOOL,
      ]);
      const sysPrompt = (
        fake.streamed[0].messages as { role: string; content: string }[]
      )[0].content;
      expect(sysPrompt).toContain("<available_skills>");
      expect(sysPrompt).toContain("<name>storyboard</name>");

      // Turn 1 Round 1 unlocked read_skill_resource, run_skill_script, and render_panel.
      expect(extractToolNames(fake.streamed[1])).toStrictEqual([
        LOAD_SKILL_TOOL,
        READ_SKILL_RESOURCE_TOOL,
        RUN_SKILL_SCRIPT_TOOL,
        "render_panel",
      ]);

      // Turn 1 Round 2 received the forwarded PNG image part in a synthetic user message!
      const round2Messages = fake.streamed[2].messages as {
        role: string;
        content: unknown;
      }[];
      const hasImagePart = round2Messages.some(
        (msg) =>
          msg.role === "user" &&
          Array.isArray(msg.content) &&
          msg.content.some(
            (part: { type?: string }) => part.type === "image_url",
          ),
      );
      expect(hasImagePart).toBe(true);

      // Turn 2: statelessly reconstructed `storyboard` from persisted history, so
      // `render_panel` is already unlocked on Round 0!
      const turn2 = await agent.complete({
        userId: "user_1",
        conversationId: turn1.conversationId,
        message: "Add an outro panel",
      });

      expect(turn2.text).toBe("Updated Outro.");
      expect(extractToolNames(fake.streamed[3])).toStrictEqual([
        LOAD_SKILL_TOOL,
        READ_SKILL_RESOURCE_TOOL,
        RUN_SKILL_SCRIPT_TOOL,
        "render_panel",
      ]);
      expect(turn2.toolsUsed).toStrictEqual(["render_panel"]);
    } finally {
      await agent.close();
    }
  });

  it("supports eager mode, per-turn activate/only/exclude/extra, text-only image safety, and refresh()", async () => {
    const ws = await makeWorkspace();
    const skillDir = await ws.addSkill({
      dirName: "writer",
      skillMd:
        "---\nname: writer\ndescription: Clean copywriting.\n---\nWrite punchy prose.",
      files: [{ path: "assets/sample.png", content: TINY_PNG_BUFFER }],
    });

    const fake = routedFake({
      streams: [
        // Call 0 (eager): read PNG with images media OFF (must NOT send image_url)
        [
          toolCallDelta(
            0,
            "e1",
            READ_SKILL_RESOURCE_TOOL,
            '{"skill":"writer","path":"assets/sample.png"}',
            "tool_calls",
          ),
        ],
        [delta("Done text-only.", "stop"), finishOnly("stop")],
        // Call 2 (per-turn activate + extra): direct answer
        [delta("Activated!", "stop"), finishOnly("stop")],
      ],
    });
    installStreamFake(aiClients("default"), fake);

    const agent = await createAgent({
      model: { model: "test-model" },
      systemInstructions: "Base prompt.",
      skills: {
        mode: "eager",
        dirs: [ws.rootDir],
      },
    });

    try {
      const res1 = await agent.complete({ message: "Check sample" });
      expect(res1.text).toBe("Done text-only.");

      // Eager mode injected <active_skills> upfront and omitted load_skill.
      expect(extractToolNames(fake.streamed[0])).toStrictEqual([
        READ_SKILL_RESOURCE_TOOL,
      ]);
      const eagerSys = (
        fake.streamed[0].messages as { role: string; content: string }[]
      )[0].content;
      expect(eagerSys).toContain("<active_skills>");
      expect(eagerSys).toContain("Write punchy prose.");

      // Text-only model received <image .../> text marker and NO image_url part.
      const r1Msgs = fake.streamed[1].messages as {
        role: string;
        content: unknown;
      }[];
      const toolReply = r1Msgs.find((m) => m.role === "tool");
      expect(String(toolReply?.content)).toContain(
        '<image name="assets/sample.png" mimeType="image/png"',
      );
      const anyImageUrl = r1Msgs.some(
        (m) =>
          Array.isArray(m.content) &&
          m.content.some((p: { type?: string }) => p.type === "image_url"),
      );
      expect(anyImageUrl).toBe(false);

      // Refresh picks up disk changes.
      await writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: writer\ndescription: Updated copywriting.\n---\nUpdated prose.",
        "utf8",
      );
      await agent.skills?.refresh();
      expect(agent.skills?.catalog[0]?.description).toBe(
        "Updated copywriting.",
      );

      // Per-turn override: exclude configured skill, add ephemeral extra skill, activate it.
      const res2 = await agent.complete({
        message: "Use extra",
        skills: {
          mode: "on-demand",
          exclude: ["writer"],
          extra: [
            {
              name: "brand-pack",
              description: "Tenant brand tone.",
              instructions: "Speak like a pirate.",
            },
          ],
          activate: ["brand-pack"],
        },
      });
      expect(res2.text).toBe("Activated!");
      const turn2Sys = (
        fake.streamed[2].messages as { role: string; content: string }[]
      )[0].content;
      expect(turn2Sys).toContain("Speak like a pirate.");
      expect(turn2Sys).not.toContain("Updated prose.");
    } finally {
      await agent.close();
    }
  });

  it("drops compacted skills back to on-demand on same-turn compaction and auto-poisons semanticCache after run_skill_script", async () => {
    const ws = await makeWorkspace();
    const skillDir = await ws.addSkill({
      dirName: "ops-kit",
      skillMd: [
        "---",
        "name: ops-kit",
        "description: Operations toolkit.",
        "---",
        `# Ops Rules\n${"Always verify checksums before deploying. ".repeat(20)}`,
      ].join("\n"),
      files: [
        {
          path: "scripts/ping.mjs",
          content: "console.log('pong:' + process.argv[2]);\n",
        },
      ],
    });

    const deployTool: ToolSpec = {
      name: "deploy_release",
      definitions: {
        type: "function",
        function: {
          name: "deploy_release",
          description: "Deploy release",
          parameters: { type: "object", properties: {} },
        },
      },
      make: () => async () => ({ deployed: true }),
    };

    const opsSkill = await loadSkillFromDir(skillDir, { tools: [deployTool] });
    installEmbeddingFake(aiClients("embedding"), embeddingFake(8));

    const fake = routedFake({
      streams: [
        // Turn 1: load_skill + run_skill_script
        [
          toolCallDelta(
            0,
            "s1",
            LOAD_SKILL_TOOL,
            '{"name":"ops-kit"}',
            "tool_calls",
          ),
        ],
        [
          toolCallDelta(
            0,
            "s2",
            RUN_SKILL_SCRIPT_TOOL,
            '{"skill":"ops-kit","script":"scripts/ping.mjs","args":["v1"]}',
            "tool_calls",
          ),
        ],
        [delta("Ping v1 succeeded.", "stop"), finishOnly("stop")],
        // Turn 2 (exact same question as Turn 1!): semanticCache MUST NOT hit
        // because Turn 1 ran run_skill_script (auto-poisoned).
        [delta("Fresh reply on turn 2.", "stop"), finishOnly("stop")],
        // Turn 3: compaction fires on this turn, folding Turn 1 past throughMessageId,
        // so deploy_release is no longer advertised on Turn 3 Round 0!
        [delta("Turn 3 after compaction.", "stop"), finishOnly("stop")],
      ],
      completions: [
        completionOf("Summary: user ran ops-kit ping script for v1."),
      ],
    });
    installStreamFake(aiClients("default"), fake);

    const agent = await createAgent({
      model: { model: "test-model" },
      systemInstructions: "Operations assistant.",
      skills: {
        specs: [opsSkill],
        scriptRunner: createLocalScriptRunner({ cwd: ws.rootDir }),
      },
      conversation: { persist: true },
      compaction: {
        tokenThreshold: 120,
        keepRecentMessages: 2,
        maxTokens: 256,
        temperature: 0.2,
      },
      semanticCache: {
        similarity: 0.85,
        windowHours: 24,
      },
    });

    try {
      const turn1 = await agent.complete({
        userId: "ops_user",
        message: "Run ops ping check",
      });
      expect(turn1.text).toBe("Ping v1 succeeded.");
      expect(turn1.cached).toBe(false);

      // Turn 2 asks the exact same prompt: auto-poisoned by run_skill_script -> NOT cached.
      // Because Turn 1 is still uncompacted, deploy_release is unlocked on Turn 2 Round 0.
      const turn2 = await agent.complete({
        userId: "ops_user",
        conversationId: turn1.conversationId,
        message: "Run ops ping check",
      });
      expect(turn2.cached).toBe(false);
      expect(turn2.text).toBe("Fresh reply on turn 2.");
      expect(extractToolNames(fake.streamed[3])).toStrictEqual([
        LOAD_SKILL_TOOL,
        READ_SKILL_RESOURCE_TOOL,
        RUN_SKILL_SCRIPT_TOOL,
        "deploy_release",
      ]);

      // Turn 3 triggers cross-turn compaction on Turn 1 BEFORE bindTurnSkills runs.
      // Compaction summarized Turn 1's load_skill trace directly AND reverted ops-kit to on-demand!
      const turn3 = await agent.complete({
        userId: "ops_user",
        conversationId: turn1.conversationId,
        message: "Unrelated question after compaction",
      });
      expect(turn3.text).toBe("Turn 3 after compaction.");
      expect(fake.completed.length).toBe(1);
      const summaryPrompt = (
        fake.completed[0].messages as { content: string }[]
      )[0].content;
      expect(summaryPrompt).toContain("Always verify checksums");
      expect(extractToolNames(fake.streamed[4])).toStrictEqual([
        LOAD_SKILL_TOOL,
      ]);
    } finally {
      await agent.close();
    }
  });
});

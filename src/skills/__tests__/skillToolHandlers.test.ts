import { realpath } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTempSkillWorkspace,
  type TempSkillWorkspace,
} from "../../../test/test-utils/skillFixtures";
import { RequestAbortedError } from "../../tools/execution/errors";
import { buildToolRegistry, type ToolSpec } from "../../tools/toolRegistry";
import {
  bindTurnSkills,
  createLocalScriptRunner,
  createSkillToolset,
  loadSkillFromDir,
} from "../index";
import {
  LIST_SKILLS_TOOL,
  LOAD_SKILL_TOOL,
  READ_SKILL_RESOURCE_TOOL,
  RUN_SKILL_SCRIPT_TOOL,
} from "../tools/definitions";

function makeToolSpec(name: string, desc = `Tool ${name}`): ToolSpec {
  return {
    name,
    definitions: {
      type: "function",
      function: {
        name,
        description: desc,
        parameters: { type: "object", properties: {} },
      },
    },
    make: () => async () => ({ ran: name }),
  };
}

function toolNamesFrom(snapshot: {
  availableTools: readonly { type: string; function?: { name: string } }[];
}): string[] {
  return snapshot.availableTools
    .filter(
      (t): t is { type: "function"; function: { name: string } } =>
        t.type === "function" && t.function !== undefined,
    )
    .map((t) => t.function.name);
}

describe("built-in skill tool handlers, policies, and error branches", () => {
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

  it("handles dynamic instructions/tools, policy overrides, and all validation/error branches", async () => {
    const failingRunner = vi.fn(async () => {
      throw new Error("boom-script");
    });
    const dynSkill = {
      name: "dyn-skill",
      description: "Dynamic instructions and tools.",
      compatibility: "linux",
      instructions: async (ctx: { userId: string }) =>
        `Hello ${ctx.userId} from dynamic skill`,
      tools: async () => [makeToolSpec("dyn_tool")],
      readResource: async (rel: string) => {
        if (rel === "boom.txt") throw new Error("boom-read");
        return `content:${rel}`;
      },
      scripts: ["go.mjs"],
    };
    const noScriptSkill = {
      name: "no-script",
      description: "Active skill without scripts.",
      instructions: "Just text.",
      scriptRunner: false as const,
      scripts: ["blocked.mjs"],
    };

    const onConfirm = vi.fn(async () => true);
    const options = {
      specs: [dynSkill, noScriptSkill],
      discovery: "both" as const,
      scriptRunner: failingRunner,
      toolPolicies: {
        listSkills: { cache: { ttl: 60 }, maxCalls: 5, concurrency: 2 },
        loadSkill: {
          stream: { emitResult: "full" as const },
          maxResultTokens: 2000,
        },
        readResource: { maxCalls: 5 },
        runScript: { requireConfirmation: true, onConfirm },
      },
    };

    const baseRegistry = buildToolRegistry({ userId: "u42" }, []);
    const bound = await bindTurnSkills({
      configuredSpecs: [dynSkill, noScriptSkill],
      options,
      turnInput: { only: ["dyn-skill", "no-script"] },
      history: [],
      baseRegistry,
      globalToolNames: new Set(),
      ctx: { userId: "u42" },
    });

    const r0 = bound.getRoundTools();
    expect(toolNamesFrom(r0)).toStrictEqual([
      LIST_SKILLS_TOOL,
      LOAD_SKILL_TOOL,
    ]);
    expect(r0.toolConcurrency?.[LIST_SKILLS_TOOL]).toBe(2);
    expect(r0.toolMaxResultTokens?.[LOAD_SKILL_TOOL]).toBe(2000);

    const execCtx = { toolCallId: "x1", callIndex: 1, callTotal: 1 };
    expect(
      await r0.handlers[LIST_SKILLS_TOOL]({ query: 123 }, execCtx),
    ).toContain("INVALID_ARGUMENTS");
    const allListed = (await r0.handlers[LIST_SKILLS_TOOL]({}, execCtx)) as {
      skills: { name: string; compatibility?: string }[];
    };
    expect(allListed.skills[0]?.compatibility).toBe("linux");

    expect(await r0.handlers[LOAD_SKILL_TOOL]({ name: "" }, execCtx)).toContain(
      "INVALID_ARGUMENTS",
    );
    expect(
      await r0.handlers[LOAD_SKILL_TOOL]({ name: "nope" }, execCtx),
    ).toContain("SKILL_NOT_FOUND");

    await r0.handlers[LOAD_SKILL_TOOL]({ name: "no-script" }, execCtx);
    const loadedDyn = await r0.handlers[LOAD_SKILL_TOOL](
      { name: "dyn-skill" },
      execCtx,
    );
    expect(loadedDyn).toContain("Hello u42 from dynamic skill");
    expect(loadedDyn).toContain('Unlocked tools now available: "dyn_tool"');

    const reloadedDyn = await r0.handlers[LOAD_SKILL_TOOL](
      { name: "dyn-skill" },
      execCtx,
    );
    expect(reloadedDyn).toContain("Hello u42 from dynamic skill");

    const r1 = bound.getRoundTools();
    expect(
      await r1.handlers[READ_SKILL_RESOURCE_TOOL](
        { skill: "", path: "" },
        execCtx,
      ),
    ).toContain("INVALID_ARGUMENTS");
    expect(
      await r1.handlers[READ_SKILL_RESOURCE_TOOL](
        { skill: "nope", path: "a.txt" },
        execCtx,
      ),
    ).toContain("SKILL_NOT_FOUND");
    expect(
      await r1.handlers[READ_SKILL_RESOURCE_TOOL](
        { skill: "dyn-skill", path: "boom.txt" },
        execCtx,
      ),
    ).toContain("RESOURCE_READ_FAILED");

    expect(
      await r1.handlers[RUN_SKILL_SCRIPT_TOOL](
        { skill: "", script: "" },
        execCtx,
      ),
    ).toContain("INVALID_ARGUMENTS");
    expect(
      await r1.handlers[RUN_SKILL_SCRIPT_TOOL](
        { skill: "nope", script: "a.mjs" },
        execCtx,
      ),
    ).toContain("SKILL_NOT_FOUND");
    expect(
      await r1.handlers[RUN_SKILL_SCRIPT_TOOL](
        { skill: "no-script", script: "blocked.mjs" },
        execCtx,
      ),
    ).toContain("SCRIPTS_UNAVAILABLE");
    expect(
      await r1.handlers[RUN_SKILL_SCRIPT_TOOL](
        { skill: "dyn-skill", script: "go.mjs" },
        execCtx,
      ),
    ).toContain("SCRIPT_EXECUTION_FAILED");
    expect(onConfirm).toHaveBeenCalledTimes(4);
  });

  it("rejects inactive skill access, duplicate declarations, invalid turn overrides, and propagates aborts", async () => {
    const baseRegistry = buildToolRegistry({ userId: "u42" }, []);
    const execCtx = { toolCallId: "x2", callIndex: 1, callTotal: 1 };
    const noopRunner = async () => ({ exitCode: 0, stdout: "", stderr: "" });

    const skillA = {
      name: "skill-a",
      description: "Inactive skill.",
      instructions: "Body A",
      readResource: async () => "a",
      scripts: ["a.mjs"],
    };
    const skillB = {
      name: "skill-b",
      description: "Active skill.",
      instructions: "Body B",
      readResource: async () => "b",
      scripts: ["b.mjs"],
      scriptRunner: noopRunner,
    };

    const boundInactive = await bindTurnSkills({
      configuredSpecs: [skillA, skillB],
      options: { specs: [skillA, skillB], scriptRunner: noopRunner },
      turnInput: { activate: ["skill-b"] },
      history: [],
      baseRegistry,
      globalToolNames: new Set(),
      ctx: { userId: "u42" },
    });
    const ri = boundInactive.getRoundTools();
    expect(
      await ri.handlers[READ_SKILL_RESOURCE_TOOL](
        { skill: "skill-a", path: "ok.txt" },
        execCtx,
      ),
    ).toContain("SKILL_NOT_ACTIVE");
    expect(
      await ri.handlers[RUN_SKILL_SCRIPT_TOOL](
        { skill: "skill-a", script: "a.mjs" },
        execCtx,
      ),
    ).toContain("SKILL_NOT_ACTIVE");

    await expect(
      bindTurnSkills({
        configuredSpecs: [skillA],
        options: { specs: [skillA] },
        turnInput: { activate: ["unknown"] },
        history: [],
        baseRegistry,
        globalToolNames: new Set(),
        ctx: { userId: "u1" },
      }),
    ).rejects.toThrow('unknown or unavailable skill "unknown"');

    await expect(
      bindTurnSkills({
        configuredSpecs: [skillA],
        options: { specs: [skillA] },
        turnInput: { extra: [skillA] },
        history: [],
        baseRegistry,
        globalToolNames: new Set(),
        ctx: { userId: "u1" },
      }),
    ).rejects.toThrow("duplicates a skill already available on this turn");

    await expect(
      createSkillToolset({ specs: [skillA, skillA] }),
    ).rejects.toThrow('Duplicate skill name "skill-a"');

    const ws = await makeWorkspace();
    await ws.addSkill({
      dirName: "skill-a",
      skillMd: "---\nname: skill-a\ndescription: From disk.\n---\nBody",
    });
    await expect(
      createSkillToolset({ specs: [skillA], dirs: [ws.rootDir] }),
    ).rejects.toThrow(
      'Duplicate skill name "skill-a" found in SkillOptions.dirs',
    );

    const abortSkill = {
      name: "abort-skill",
      description: "Aborts on read and script.",
      instructions: "Body",
      readResource: async () => {
        throw new RequestAbortedError();
      },
      scripts: ["go.mjs"],
      scriptRunner: async () => {
        throw new RequestAbortedError();
      },
    };
    const abortBound = await bindTurnSkills({
      configuredSpecs: [abortSkill],
      options: { specs: [abortSkill], mode: "eager" },
      turnInput: undefined,
      history: [],
      baseRegistry,
      globalToolNames: new Set(),
      ctx: { userId: "u1" },
    });
    const abortTools = abortBound.getRoundTools();
    const ac = new AbortController();
    ac.abort();
    await expect(
      abortTools.handlers[READ_SKILL_RESOURCE_TOOL](
        { skill: "abort-skill", path: "a.txt" },
        { toolCallId: "ab1", callIndex: 1, callTotal: 1, signal: ac.signal },
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    await expect(
      abortTools.handlers[RUN_SKILL_SCRIPT_TOOL](
        { skill: "abort-skill", script: "go.mjs", args: ["--x"], stdin: "hi" },
        { toolCallId: "ab2", callIndex: 1, callTotal: 1, signal: ac.signal },
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);

    await expect(
      createSkillToolset({
        specs: [
          {
            name: "dup-tools",
            description: "Dup tool inside skill.",
            instructions: "x",
            tools: [makeToolSpec("same_t"), makeToolSpec("same_t")],
          },
        ],
      }),
    ).rejects.toThrow('declares duplicate tool name "same_t"');

    await expect(
      createSkillToolset({
        specs: [
          {
            name: "bad-cap",
            description: "Invalid maxResultTokens.",
            instructions: "x",
            tools: [{ ...makeToolSpec("capped"), maxResultTokens: 0 }],
          },
        ],
      }),
    ).rejects.toThrow("maxResultTokens must be a positive safe integer");
  });

  it("sandboxes script paths before calling custom runners, normalizes ./ and scripts/ prefixes, and supports loadSkill cache + concurrency", async () => {
    const ws = await makeWorkspace();
    const outside = await ws.writeExternalFile("escape.mjs", "console.log(1)");
    const skillDir = await ws.addSkill({
      dirName: "guarded",
      skillMd: "---\nname: guarded\ndescription: Guarded skill.\n---\nBody",
      files: [
        { path: "references/doc.md", content: "Hello ref" },
        { path: "scripts/run.mjs", content: "console.log('ok')\n" },
      ],
      symlinks: [{ path: "scripts/link.mjs", target: outside }],
    });

    const customRunner = vi.fn(async (req: { script: string }) => ({
      exitCode: 0,
      stdout: `ran:${req.script}`,
      stderr: "",
    }));
    const spec = await loadSkillFromDir(skillDir, {
      scriptRunner: customRunner,
    });
    const baseRegistry = buildToolRegistry({ userId: "u_cache" }, []);
    const bound = await bindTurnSkills({
      configuredSpecs: [spec],
      options: { specs: [spec] },
      turnInput: { activate: ["guarded"] },
      history: [],
      baseRegistry,
      globalToolNames: new Set(),
      ctx: { userId: "u_cache" },
    });

    const tools = bound.getRoundTools();
    const execCtx = { toolCallId: "g1", callIndex: 1, callTotal: 1 };

    // Leading `./` works on read_skill_resource.
    expect(
      await tools.handlers[READ_SKILL_RESOURCE_TOOL](
        { skill: "guarded", path: "./references/doc.md" },
        execCtx,
      ),
    ).toBe('<file name="references/doc.md">\nHello ref\n</file>');

    // Traversal and symlink escapes are blocked BEFORE invoking customRunner.
    expect(
      await tools.handlers[RUN_SKILL_SCRIPT_TOOL](
        { skill: "guarded", script: "../SKILL.md" },
        execCtx,
      ),
    ).toContain("SCRIPT_EXECUTION_FAILED");
    expect(
      await tools.handlers[RUN_SKILL_SCRIPT_TOOL](
        { skill: "guarded", script: "link.mjs" },
        execCtx,
      ),
    ).toContain("SCRIPT_EXECUTION_FAILED");
    expect(customRunner).not.toHaveBeenCalled();

    // Accidental `scripts/` and `./` prefixes normalize cleanly and pass canonical scriptPath.
    const okRes = await tools.handlers[RUN_SKILL_SCRIPT_TOOL](
      { skill: "guarded", script: "./scripts/run.mjs", args: ["--flag"] },
      execCtx,
    );
    expect(okRes).toStrictEqual({
      exitCode: 0,
      stdout: "ran:run.mjs",
      stderr: "",
    });
    expect(customRunner).toHaveBeenCalledTimes(1);
    expect(customRunner.mock.calls[0]?.[0]).toMatchObject({
      script: "run.mjs",
      scriptPath: await realpath(path.join(skillDir, "scripts/run.mjs")),
      skillDir: await realpath(skillDir),
    });

    // Two-phase loadSkill cache: Turn 2 hits cache without re-running instructions()
    // while STILL activating the skill and unlocking its tools + resources!
    const instructionsSpy = vi.fn(async () => "Expensive fetched instructions");
    const cachedSkill = {
      name: "cached-skill",
      description: "Uses loadSkill cache.",
      instructions: instructionsSpy,
      tools: [makeToolSpec("unlocked_from_cache")],
      readResource: async () => "cached-ref",
    };

    const cacheOpts = {
      specs: [cachedSkill],
      toolPolicies: {
        loadSkill: {
          cache: { ttl: 300, scoped: true },
        },
      },
    };

    const turn1Bound = await bindTurnSkills({
      configuredSpecs: [cachedSkill],
      options: cacheOpts,
      turnInput: undefined,
      history: [],
      baseRegistry: buildToolRegistry({ userId: "u_cache" }, []),
      globalToolNames: new Set(),
      ctx: { userId: "u_cache" },
    });
    const t1r0 = turn1Bound.getRoundTools();
    // Default concurrency for load_skill is 1.
    expect(t1r0.toolConcurrency?.[LOAD_SKILL_TOOL]).toBe(1);
    const out1 = await t1r0.handlers[LOAD_SKILL_TOOL](
      { name: "cached-skill" },
      execCtx,
    );
    expect(out1).toContain("Expensive fetched instructions");
    expect(instructionsSpy).toHaveBeenCalledTimes(1);
    expect(toolNamesFrom(turn1Bound.getRoundTools())).toStrictEqual([
      LOAD_SKILL_TOOL,
      READ_SKILL_RESOURCE_TOOL,
      "unlocked_from_cache",
    ]);

    // Fresh Turn 2 (empty history) with override concurrency: 4.
    const turn2Bound = await bindTurnSkills({
      configuredSpecs: [cachedSkill],
      options: {
        ...cacheOpts,
        toolPolicies: {
          loadSkill: {
            cache: { ttl: 300, scoped: true },
            concurrency: 4,
          },
        },
      },
      turnInput: undefined,
      history: [],
      baseRegistry: buildToolRegistry({ userId: "u_cache" }, []),
      globalToolNames: new Set(),
      ctx: { userId: "u_cache" },
    });
    const t2r0 = turn2Bound.getRoundTools();
    expect(t2r0.toolConcurrency?.[LOAD_SKILL_TOOL]).toBe(4);
    expect(toolNamesFrom(t2r0)).toStrictEqual([LOAD_SKILL_TOOL]);

    const out2 = await t2r0.handlers[LOAD_SKILL_TOOL](
      { name: "cached-skill" },
      execCtx,
    );
    expect(out2).toBe(out1);
    // Instructions resolver did NOT re-run (cache hit), yet tools STILL unlocked!
    expect(instructionsSpy).toHaveBeenCalledTimes(1);
    expect(toolNamesFrom(turn2Bound.getRoundTools())).toStrictEqual([
      LOAD_SKILL_TOOL,
      READ_SKILL_RESOURCE_TOOL,
      "unlocked_from_cache",
    ]);
  });

  it("unlocks read_skill_resource and lists root sibling and custom-directory files in load_skill manifest", async () => {
    const ws = await createTempSkillWorkspace();
    workspaces.push(ws);
    const skillDir = await ws.addSkill({
      dirName: "remotion-maps",
      skillMd: [
        "---",
        "name: remotion-maps",
        "description: Create map videos.",
        "---",
        "Load techniques/cesium/TECHNIQUE.md or 3d.md.",
      ].join("\n"),
      files: [
        { path: "3d.md", content: "3D markup rules" },
        {
          path: "techniques/cesium/TECHNIQUE.md",
          content: "Cesium flyover instructions",
        },
      ],
    });

    const mapSkill = await loadSkillFromDir(skillDir);
    const bound = await bindTurnSkills({
      configuredSpecs: [mapSkill],
      options: {
        specs: [mapSkill],
        scriptRunner: createLocalScriptRunner({ cwd: ws.rootDir }),
      },
      turnInput: undefined,
      history: [],
      baseRegistry: buildToolRegistry({ userId: "u_maps" }, []),
      globalToolNames: new Set(),
      ctx: { userId: "u_maps" },
    });

    const r0 = bound.getRoundTools();
    expect(toolNamesFrom(r0)).toStrictEqual([LOAD_SKILL_TOOL]);
    const execCtx = { toolCallId: "tc_maps", callIndex: 1, callTotal: 1 };

    const loaded = await r0.handlers[LOAD_SKILL_TOOL](
      { name: "remotion-maps" },
      execCtx,
    );
    expect(loaded).toContain('"3d.md"');
    expect(loaded).toContain('"techniques/cesium/TECHNIQUE.md"');

    // Only read_skill_resource unlocks (no top-level scripts/ => no run_skill_script).
    const r1 = bound.getRoundTools();
    expect(toolNamesFrom(r1)).toStrictEqual([
      LOAD_SKILL_TOOL,
      READ_SKILL_RESOURCE_TOOL,
    ]);

    const rootOut = await r1.handlers[READ_SKILL_RESOURCE_TOOL](
      { skill: "remotion-maps", path: "./3d.md" },
      execCtx,
    );
    expect(rootOut).toBe('<file name="3d.md">\n3D markup rules\n</file>');

    const nestedOut = await r1.handlers[READ_SKILL_RESOURCE_TOOL](
      { skill: "remotion-maps", path: "techniques/cesium/TECHNIQUE.md" },
      execCtx,
    );
    expect(nestedOut).toBe(
      '<file name="techniques/cesium/TECHNIQUE.md">\nCesium flyover instructions\n</file>',
    );
  });
});

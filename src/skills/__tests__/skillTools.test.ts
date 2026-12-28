import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTempSkillWorkspace,
  type TempSkillWorkspace,
} from "../../../test/test-utils/skillFixtures";
import { buildToolRegistry, type ToolSpec } from "../../tools/toolRegistry";
import {
  bindTurnSkills,
  createLocalScriptRunner,
  createSkillToolset,
  loadSkillFromDir,
} from "../index";
import { formatAvailableSkillsCatalog } from "../prompt/formatSkillsPrompt";
import {
  LIST_SKILLS_TOOL,
  LOAD_SKILL_TOOL,
  READ_SKILL_RESOURCE_TOOL,
  RUN_SKILL_SCRIPT_TOOL,
} from "../tools/definitions";
import { buildSkillManifestFooter } from "../tools/manifestFooter";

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

describe("createSkillToolset & bindTurnSkills", () => {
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

  it("gates read_skill_resource, run_skill_script, and skill tools progressively until load_skill runs", async () => {
    const ws = await makeWorkspace();
    const skillDir = await ws.addSkill({
      dirName: "pdf-kit",
      skillMd:
        "---\nname: pdf-kit\ndescription: PDF workflows.\n---\n# Steps\nUse extract.mjs.",
      files: [
        { path: "references/guide.md", content: "Guide text." },
        {
          path: "scripts/extract.mjs",
          content: "console.log('args:' + process.argv.slice(2).join(','));\n",
        },
      ],
    });

    const extractTool = makeToolSpec("extract_pdf");
    const pdfSkill = await loadSkillFromDir(skillDir, { tools: [extractTool] });
    const runner = createLocalScriptRunner({ cwd: ws.rootDir });

    const options = {
      specs: [pdfSkill],
      scriptRunner: runner,
    };
    const toolset = await createSkillToolset(options);
    expect(toolset.catalog).toStrictEqual([
      {
        name: "pdf-kit",
        description: "PDF workflows.",
        eager: false,
        hasResources: true,
        hasScripts: true,
        scriptsEnabled: true,
        staticToolNames: ["extract_pdf"],
      },
    ]);

    const sharedUsedTools = new Set<string>();
    const baseRegistry = buildToolRegistry({ userId: "u1" }, [], {
      usedTools: sharedUsedTools,
    });
    const bound = await bindTurnSkills({
      configuredSpecs: toolset.specs,
      options,
      turnInput: undefined,
      history: [],
      baseRegistry,
      globalToolNames: new Set(),
      ctx: { userId: "u1" },
      sharedUsedTools,
    });

    // Prompt has standard <available_skills> XML catalog.
    expect(bound.promptBlock).toContain("<available_skills>");
    expect(bound.promptBlock).toContain("<name>pdf-kit</name>");
    expect(bound.promptBlock).toContain(
      "<description>PDF workflows.</description>",
    );

    // Round 0: ONLY load_skill is visible (zero schema clutter).
    const round0 = bound.getRoundTools();
    expect(toolNamesFrom(round0)).toStrictEqual([LOAD_SKILL_TOOL]);

    // Calling load_skill activates the skill and returns instructions + runtime manifest footer.
    const loadResult = await round0.handlers[LOAD_SKILL_TOOL](
      { name: "pdf-kit" },
      { toolCallId: "c1", callIndex: 1, callTotal: 1 },
    );
    expect(typeof loadResult).toBe("string");
    expect(loadResult).toContain("# Steps\nUse extract.mjs.");
    expect(loadResult).toContain(
      'Readable files (use `read_skill_resource` with `skill: "pdf-kit"`): "references/guide.md", "scripts/extract.mjs"',
    );
    expect(loadResult).toContain(
      'Executable scripts (use `run_skill_script` with `skill: "pdf-kit"`, `script: "<filename>"`, and `args: [...]`; do not pass the interpreter name in `args`): "extract.mjs"',
    );
    expect(loadResult).toContain('Unlocked tools now available: "extract_pdf"');

    // Round 1: read_skill_resource, run_skill_script, and extract_pdf are now unlocked.
    const round1 = bound.getRoundTools();
    expect(toolNamesFrom(round1)).toStrictEqual([
      LOAD_SKILL_TOOL,
      READ_SKILL_RESOURCE_TOOL,
      RUN_SKILL_SCRIPT_TOOL,
      "extract_pdf",
    ]);

    // Read reference and inspect script source as read-only text.
    const refRes = await round1.handlers[READ_SKILL_RESOURCE_TOOL](
      { skill: "pdf-kit", path: "references/guide.md" },
      { toolCallId: "c2", callIndex: 1, callTotal: 1 },
    );
    expect(refRes).toBe(
      '<file name="references/guide.md">\nGuide text.\n</file>',
    );

    const scriptSrc = await round1.handlers[READ_SKILL_RESOURCE_TOOL](
      { skill: "pdf-kit", path: "scripts/extract.mjs" },
      { toolCallId: "c3", callIndex: 2, callTotal: 2 },
    );
    expect(scriptSrc).toContain("console.log('args:'");

    // Execute script via run_skill_script.
    const execRes = await round1.handlers[RUN_SKILL_SCRIPT_TOOL](
      { skill: "pdf-kit", script: "extract.mjs", args: ["a", "b"] },
      { toolCallId: "c4", callIndex: 1, callTotal: 1 },
    );
    expect(execRes).toStrictEqual({
      exitCode: 0,
      stdout: "args:a,b\n",
      stderr: "",
    });

    // Execute dynamically unlocked native ToolSpec.
    const toolRes = await round1.handlers.extract_pdf(
      {},
      { toolCallId: "c5", callIndex: 1, callTotal: 1 },
    );
    expect(toolRes).toStrictEqual({ ran: "extract_pdf" });
    expect([...bound.usedTools].sort()).toStrictEqual([
      "extract_pdf",
      LOAD_SKILL_TOOL,
      READ_SKILL_RESOURCE_TOOL,
      RUN_SKILL_SCRIPT_TOOL,
    ]);
  });

  it("allows shared ToolSpecs across multiple skills while rejecting conflicting definitions and collisions", async () => {
    const sharedTts = makeToolSpec("tts_generate", "Generate voiceover");
    const skillA = {
      name: "remotion-studio",
      description: "Remotion video production.",
      instructions: "Use Remotion.",
      tools: [sharedTts, makeToolSpec("remotion_render")],
    };
    const skillB = {
      name: "storyboard-shorts",
      description: "Illustrated shorts.",
      instructions: "Use Storyboard.",
      tools: [sharedTts, makeToolSpec("cutout_sprite")],
    };

    const toolset = await createSkillToolset({ specs: [skillA, skillB] });
    const baseRegistry = buildToolRegistry({ userId: "u1" }, []);
    const bound = await bindTurnSkills({
      configuredSpecs: toolset.specs,
      options: { specs: [skillA, skillB], mode: "eager" },
      turnInput: undefined,
      history: [],
      baseRegistry,
      globalToolNames: new Set(),
      ctx: { userId: "u1" },
    });

    // Shared `tts_generate` appears once, not duplicated.
    expect(toolNamesFrom(bound.getRoundTools())).toStrictEqual([
      "tts_generate",
      "remotion_render",
      "cutout_sprite",
    ]);

    // Conflicting definitions for the same shared name throw at construction.
    const conflictingB = {
      ...skillB,
      tools: [makeToolSpec("tts_generate", "DIFFERENT description")],
    };
    await expect(
      createSkillToolset({ specs: [skillA, conflictingB] }),
    ).rejects.toThrow('Conflicting definitions for shared tool "tts_generate"');

    // Collisions with global tools or reserved skill tool names throw at construction.
    await expect(
      createSkillToolset({ specs: [skillA] }, new Set(["remotion_render"])),
    ).rejects.toThrow("duplicates a tool already registered on the agent");
    await expect(
      createSkillToolset({ specs: [skillA] }, new Set([LOAD_SKILL_TOOL])),
    ).rejects.toThrow("collides with a built-in skill tool name");
    await expect(
      createSkillToolset({
        specs: [
          {
            name: "bad-tool",
            description: "Collides with reserved.",
            instructions: "x",
            tools: [makeToolSpec(RUN_SKILL_SCRIPT_TOOL)],
          },
        ],
      }),
    ).rejects.toThrow("collides with a reserved built-in skill tool name");
  });

  it("isolates per-turn extra skills from agent scriptRunner and enforces activation + confirmation policies", async () => {
    const agentRunner = vi.fn(async () => ({
      exitCode: 0,
      stdout: "ran",
      stderr: "",
    }));

    const configured = {
      name: "trusted-skill",
      description: "Trusted host skill.",
      instructions: "Run run.mjs.",
      scripts: ["run.mjs"],
      readResource: async () => "doc",
    };
    const blocked = {
      name: "third-party",
      description: "Untrusted skill.",
      instructions: "Has scripts but blocked.",
      scripts: ["evil.sh"],
      scriptRunner: false as const,
    };
    const extraSkill = {
      name: "tenant-extra",
      description: "Ephemeral per-turn skill.",
      instructions: "Should never inherit agent scriptRunner.",
      scripts: ["attempt.sh"],
    };

    const options = {
      specs: [configured, blocked],
      scriptRunner: agentRunner,
      discovery: "tool" as const,
      toolPolicies: {
        runScript: {
          requireConfirmation: true,
        },
      },
    };
    const baseRegistry = buildToolRegistry({ userId: "u1" }, []);
    const bound = await bindTurnSkills({
      configuredSpecs: [configured, blocked],
      options,
      turnInput: { extra: [extraSkill] },
      history: [],
      baseRegistry,
      globalToolNames: new Set(),
      ctx: { userId: "u1" },
      // No onConfirm -> fail-closed when requireConfirmation: true!
    });

    // discovery: "tool" injects zero prompt text and exposes list_skills + load_skill.
    expect(bound.promptBlock).toBe("");
    const round0 = bound.getRoundTools();
    expect(toolNamesFrom(round0)).toStrictEqual([
      LIST_SKILLS_TOOL,
      LOAD_SKILL_TOOL,
    ]);

    const listed = (await round0.handlers[LIST_SKILLS_TOOL](
      { query: "tenant" },
      { toolCallId: "l1", callIndex: 1, callTotal: 1 },
    )) as { skills: { name: string; hasScripts: boolean }[] };
    expect(listed.skills).toStrictEqual([
      {
        name: "tenant-extra",
        description: "Ephemeral per-turn skill.",
        active: false,
        hasResources: false,
        hasScripts: false,
      },
    ]);

    // Activating blocked & extra skills MUST NOT unlock run_skill_script.
    await round0.handlers[LOAD_SKILL_TOOL](
      { name: "third-party" },
      { toolCallId: "l2", callIndex: 1, callTotal: 1 },
    );
    await round0.handlers[LOAD_SKILL_TOOL](
      { name: "tenant-extra" },
      { toolCallId: "l3", callIndex: 2, callTotal: 2 },
    );
    expect(toolNamesFrom(bound.getRoundTools())).toStrictEqual([
      LIST_SKILLS_TOOL,
      LOAD_SKILL_TOOL,
    ]);

    // Activating trusted-skill unlocks read_skill_resource + run_skill_script.
    await round0.handlers[LOAD_SKILL_TOOL](
      { name: "trusted-skill" },
      { toolCallId: "l4", callIndex: 3, callTotal: 3 },
    );
    const round2 = bound.getRoundTools();
    expect(toolNamesFrom(round2)).toStrictEqual([
      LIST_SKILLS_TOOL,
      LOAD_SKILL_TOOL,
      READ_SKILL_RESOURCE_TOOL,
      RUN_SKILL_SCRIPT_TOOL,
    ]);

    // Without onConfirm, requireConfirmation: true fails closed.
    const denied = await round2.handlers[RUN_SKILL_SCRIPT_TOOL](
      { skill: "trusted-skill", script: "run.mjs" },
      { toolCallId: "s1", callIndex: 1, callTotal: 1 },
    );
    expect(denied).toContain("CONFIRMATION_REQUIRED");
    expect(agentRunner).not.toHaveBeenCalled();

    // Reading resource for a non-active skill or missing skill returns clean errors.
    const notActive = await round2.handlers[READ_SKILL_RESOURCE_TOOL](
      { skill: "third-party", path: "references/x.md" },
      { toolCallId: "r1", callIndex: 1, callTotal: 1 },
    );
    expect(notActive).toContain("RESOURCES_UNAVAILABLE");
  });

  it("refreshes disk-backed skills in place and supports host readResource + prompt formatting helpers", async () => {
    const ws = await makeWorkspace();
    const skillDir = await ws.addSkill({
      dirName: "live-skill",
      skillMd: "---\nname: live-skill\ndescription: Version 1.\n---\nV1 body",
      files: [{ path: "references/info.md", content: "V1 ref" }],
    });

    const toolset = await createSkillToolset({ dirs: [ws.rootDir] });
    expect(toolset.catalog[0]?.description).toBe("Version 1.");
    expect(await toolset.readResource("live-skill", "references/info.md")).toBe(
      '<file name="references/info.md">\nV1 ref\n</file>',
    );

    await writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: live-skill\ndescription: Version 2.\n---\nV2 body",
      "utf8",
    );
    await toolset.refresh();
    expect(toolset.catalog[0]?.description).toBe("Version 2.");
    expect(toolset.get("live-skill")?.instructions).toBe("V2 body");

    // refresh() also reloads specs loaded via loadSkillFromDir() and passed in options.specs.
    const specDir = await ws.addSkill({
      dirName: "spec-refresh",
      skillMd:
        "---\nname: spec-refresh\ndescription: Spec V1.\n---\nSpec V1 body",
      files: [{ path: "references/a.md", content: "A1" }],
    });
    const customTool = makeToolSpec("spec_tool");
    const loadedSpec = await loadSkillFromDir(specDir, { tools: [customTool] });
    const specToolset = await createSkillToolset({ specs: [loadedSpec] });
    expect(specToolset.get("spec-refresh")?.instructions).toBe("Spec V1 body");

    await writeFile(
      path.join(specDir, "SKILL.md"),
      "---\nname: spec-refresh\ndescription: Spec V2.\n---\nSpec V2 body",
      "utf8",
    );
    await writeFile(path.join(specDir, "references/b.md"), "B2", "utf8");
    await specToolset.refresh();
    expect(specToolset.catalog[0]?.description).toBe("Spec V2.");
    expect(specToolset.get("spec-refresh")?.instructions).toBe("Spec V2 body");
    expect(specToolset.catalog[0]?.staticToolNames).toStrictEqual([
      "spec_tool",
    ]);
    expect(
      await specToolset.readResource("spec-refresh", "./references/b.md"),
    ).toBe('<file name="references/b.md">\nB2\n</file>');

    expect(
      buildSkillManifestFooter({
        skillName: "prose-only",
        resources: [],
        runnableScripts: [],
        unlockedTools: [],
      }),
    ).toBe("");
    expect(
      formatAvailableSkillsCatalog(toolset.catalog, (items) =>
        items.map((i) => i.name).join(","),
      ),
    ).toBe("live-skill");
    expect(formatAvailableSkillsCatalog([])).toBe("");

    await expect(toolset.readResource("missing-skill", "a.md")).rejects.toThrow(
      'Unknown skill "missing-skill"',
    );
    const noResToolset = await createSkillToolset({
      specs: [
        {
          name: "plain-skill",
          description: "No resources.",
          instructions: "Just prose.",
          compatibility: "node >= 20",
        },
      ],
    });
    expect(formatAvailableSkillsCatalog(noResToolset.catalog)).toContain(
      "<compatibility>node &gt;= 20</compatibility>",
    );
    await expect(
      noResToolset.readResource("plain-skill", "a.md"),
    ).rejects.toThrow("does not expose any readable resources");
  });
});

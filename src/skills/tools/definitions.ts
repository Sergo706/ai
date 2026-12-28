import type { ChatCompletionTool } from "openai/resources";
import z from "zod";

export const LIST_SKILLS_TOOL = "list_skills" as const;
export const LOAD_SKILL_TOOL = "load_skill" as const;
export const READ_SKILL_RESOURCE_TOOL = "read_skill_resource" as const;
export const RUN_SKILL_SCRIPT_TOOL = "run_skill_script" as const;

export const RESERVED_SKILL_TOOL_NAMES: ReadonlySet<string> = new Set([
  LIST_SKILLS_TOOL,
  LOAD_SKILL_TOOL,
  READ_SKILL_RESOURCE_TOOL,
  RUN_SKILL_SCRIPT_TOOL,
]);

export const listSkillsParams = z.object({
  query: z
    .string()
    .optional()
    .describe(
      "Optional keyword filter matched case-insensitively against skill names and descriptions.",
    ),
});

export const loadSkillParams = z.object({
  name: z
    .string()
    .min(1)
    .describe("Exact name of the skill to load and activate."),
});

export const readSkillResourceParams = z.object({
  skill: z.string().min(1).describe("Name of an already-activated skill."),
  path: z
    .string()
    .min(1)
    .describe(
      "Relative POSIX path inside the skill directory, e.g. 'references/schema.md', 'assets/template.pdf', or 'scripts/parse.py'.",
    ),
});

export const runSkillScriptParams = z.object({
  skill: z
    .string()
    .min(1)
    .describe("Name of an already-activated skill with scripts enabled."),
  script: z
    .string()
    .min(1)
    .describe(
      "Relative path inside the skill's scripts/ directory, e.g. 'extract.py'.",
    ),
  args: z
    .array(z.string())
    .optional()
    .describe(
      "CLI arguments passed to the script (do not include interpreter names like python, node, or bash).",
    ),
  stdin: z
    .string()
    .optional()
    .describe("Optional standard input text piped to the script."),
});

export const LIST_SKILLS_DEFINITION: ChatCompletionTool = {
  type: "function",
  function: {
    name: LIST_SKILLS_TOOL,
    description:
      "List available skills with their names, descriptions, and capabilities. Call `load_skill` with a skill name to read its full instructions and unlock its resources or tools.",
    parameters: z.toJSONSchema(listSkillsParams, { io: "input" }),
  },
};

export const LOAD_SKILL_DEFINITION: ChatCompletionTool = {
  type: "function",
  function: {
    name: LOAD_SKILL_TOOL,
    description:
      "Load and activate a skill by name, returning its full instructions along with any available references, assets, scripts, and newly unlocked tools.",
    parameters: z.toJSONSchema(loadSkillParams, { io: "input" }),
  },
};

export const READ_SKILL_RESOURCE_DEFINITION: ChatCompletionTool = {
  type: "function",
  function: {
    name: READ_SKILL_RESOURCE_TOOL,
    description:
      "Read a reference document, asset file, or script source bundled inside an activated skill.",
    parameters: z.toJSONSchema(readSkillResourceParams, { io: "input" }),
  },
};

export const RUN_SKILL_SCRIPT_DEFINITION: ChatCompletionTool = {
  type: "function",
  function: {
    name: RUN_SKILL_SCRIPT_TOOL,
    description:
      "Execute a script bundled inside an activated skill's scripts/ directory.",
    parameters: z.toJSONSchema(runSkillScriptParams, { io: "input" }),
  },
};

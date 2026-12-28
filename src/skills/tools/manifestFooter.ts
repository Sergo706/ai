import type { SkillResourceEntry } from "../types";

/** Inputs needed to render the runtime bridge note for an activated skill. */
export interface SkillManifestFooterInput {
  skillName: string;
  resources: readonly SkillResourceEntry[];
  runnableScripts: readonly string[];
  unlockedTools: readonly string[];
}

function formatQuotedList(items: readonly string[]): string {
  return items.map((item) => `"${item}"`).join(", ");
}

/**
 * Render a compact runtime footer bridging standard `SKILL.md` prose to
 * `@riavzon/ai`'s `read_skill_resource`, `run_skill_script`, and unlocked tools.
 *
 * Returns an empty string when the skill has no resources, scripts, or tools.
 */
export function buildSkillManifestFooter(
  input: SkillManifestFooterInput,
): string {
  const { skillName, resources, runnableScripts, unlockedTools } = input;
  const lines: string[] = [];

  if (resources.length > 0) {
    const paths = resources.map((entry) => entry.path);
    lines.push(
      `- Readable files (use \`read_skill_resource\` with \`skill: "${skillName}"\`): ${formatQuotedList(paths)}`,
    );
  }

  if (runnableScripts.length > 0) {
    lines.push(
      `- Executable scripts (use \`run_skill_script\` with \`skill: "${skillName}"\`, \`script: "<filename>"\`, and \`args: [...]\`; do not pass the interpreter name in \`args\`): ${formatQuotedList(runnableScripts)}`,
    );
  }

  if (unlockedTools.length > 0) {
    lines.push(
      `- Unlocked tools now available: ${formatQuotedList(unlockedTools)}`,
    );
  }

  if (lines.length === 0) return "";
  return `[Runtime Note for skill "${skillName}":\n${lines.join("\n")}]`;
}

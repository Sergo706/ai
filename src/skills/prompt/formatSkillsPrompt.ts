import type { SkillCatalogEntry } from "../types";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlAttr(value: string): string {
  return escapeXml(value).replace(/"/g, "&quot;");
}

/**
 * Format the standard `agentskills.io` `<available_skills>` XML catalog block
 * appended to the system prompt in `"on-demand"` mode.
 */
export function formatAvailableSkillsCatalog(
  entries: readonly SkillCatalogEntry[],
  customFormatter?: (skills: readonly SkillCatalogEntry[]) => string,
): string {
  if (entries.length === 0) return "";
  if (customFormatter !== undefined) return customFormatter(entries);

  const items = entries.map((skill) => {
    const lines = [
      "  <skill>",
      `    <name>${escapeXml(skill.name)}</name>`,
      `    <description>${escapeXml(skill.description)}</description>`,
    ];
    if (skill.compatibility !== undefined) {
      lines.push(
        `    <compatibility>${escapeXml(skill.compatibility)}</compatibility>`,
      );
    }
    lines.push("  </skill>");
    return lines.join("\n");
  });

  return [
    "<available_skills>",
    ...items,
    "</available_skills>",
    "When a user request matches an available skill, call `load_skill` with its `name` to load its instructions and capabilities before proceeding.",
  ].join("\n");
}

/** One resolved skill ready for upfront injection into the system prompt. */
export interface EagerSkillPromptItem {
  name: string;
  description: string;
  instructions: string;
  footer?: string;
}

/** Format eagerly injected skills into an `<active_skills>` block. */
export function formatEagerSkillsBlock(
  skills: readonly EagerSkillPromptItem[],
): string {
  if (skills.length === 0) return "";

  const blocks = skills.map((skill) => {
    const bodyParts = [skill.instructions.trim()];
    if (skill.footer !== undefined && skill.footer.trim().length > 0) {
      bodyParts.push(skill.footer.trim());
    }
    return [
      `<skill name="${escapeXmlAttr(skill.name)}">`,
      bodyParts.filter((part) => part.length > 0).join("\n\n"),
      "</skill>",
    ].join("\n");
  });

  return ["<active_skills>", ...blocks, "</active_skills>"].join("\n\n");
}
